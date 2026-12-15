/**
 * Approval surfaces: JSON export approval presentation, workspace
 * approval counts, and the separation of a historical issued document from the report's current status.
 */
import { buildAdaptiveResearchJsonExport, renderAdaptiveResearchJsonV1 } from "@/lib/adaptiveSchema/jsonExport";
import { adaptiveResearchJsonExportV1Schema } from "@/lib/adaptiveSchema/jsonExportSchema";
import type { AdaptiveResearchExportV1 } from "@/lib/adaptiveSchema/researchExport";
import { presentFamilies, rollupAutomatedOutcomes } from "@/lib/governance/workspaceGovernanceSummaryPresentation";
import { teamReviewDecisionVersionState } from "@/lib/governance/teamReviewDecisionVersion";
import { teamReviewDecisionLabel } from "@/lib/governance/approvalPresentation";

function legacyRecord(governanceStatusAtExport: AdaptiveResearchExportV1["governanceStatusAtExport"]): AdaptiveResearchExportV1 {
  return {
    version: 1,
    exportId: "exp-hist",
    runId: "run-hist",
    schemaId: "financial_valuation",
    schemaFamily: "legacy",
    schemaVersion: 1,
    reportVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    createdBy: "uid-hist",
    format: "json",
    artifactStatus: "ready",
    classification: "confidential",
    governanceStatusAtExport,
    reportSnapshot: {
      question: "What is a reasonable valuation range?",
      models: [{ modelId: "chatgpt" as never, ok: true }, { modelId: "claude" as never, ok: true }],
      reportTypeLabel: "Financial Analysis",
      consensusLevel: "weak",
      sourceGroundingLevel: "strong",
      reportGeneratedAt: "2026-01-01T00:00:00.000Z",
      legacy: { schemaId: "financial_valuation", alignedClaims: [], modelResponses: [] },
    },
    exportMetadata: { exportId: "exp-hist", runId: "run-hist", schemaVersion: 1, exportedSections: ["reportSnapshot.legacy"], createdAt: "2026-01-01T00:00:00.000Z", requestingUser: "uid-hist", finalReportVersion: 1 },
  } as unknown as AdaptiveResearchExportV1;
}

describe("JSON export (B): explicit at-export version state, legacy fields unchanged", () => {
  it.each([
    [{ decidedBy: "human", versionBinding: "current" }, "verified"],
    [{ decidedBy: "human", versionBinding: "not_current" }, "superseded"],
    [{ decidedBy: "human", versionBinding: "not_bound" }, "unverified"],
    [{ decidedBy: "policy", versionBinding: null }, "verified"],
    [{ decidedBy: "policy", versionBinding: "not_current" }, "superseded"],
    [{ decidedBy: "policy", versionBinding: "not_bound" }, "unverified"],
    [{ decidedBy: "human_earlier_version", versionBinding: null }, "superseded"],
    [{ decidedBy: "none", versionBinding: null }, "unverified"],
  ])("approved with basis %p → versionStateAtExport %p; status keeps its recorded value; schema-valid", (approval, state) => {
    const json = buildAdaptiveResearchJsonExport(legacyRecord({ family: "legacy", status: "approved", approval } as never)) as { governance: Record<string, unknown> };
    expect(json.governance.status).toBe("approved");
    expect((json.governance.approval as Record<string, unknown>).versionStateAtExport).toBe(state);
    expect((json.governance.approval as Record<string, unknown>).decidedBy).toBe(approval.decidedBy);
    expect(() => adaptiveResearchJsonExportV1Schema.parse(json)).not.toThrow();
  });
  it("a block keeps its state; needs_review has no version state (null)", () => {
    const blocked = buildAdaptiveResearchJsonExport(legacyRecord({ family: "legacy", status: "blocked", approval: { decidedBy: "human", versionBinding: "not_bound" } } as never)) as { governance: { approval: Record<string, unknown> } };
    expect(blocked.governance.approval.versionStateAtExport).toBe("unverified");
    const review = buildAdaptiveResearchJsonExport(legacyRecord({ family: "legacy", status: "needs_review", approval: { decidedBy: "none", versionBinding: null } } as never)) as { governance: { approval: Record<string, unknown> } };
    expect(review.governance.approval.versionStateAtExport).toBeNull();
  });
  it("an export issued without a recorded basis (every export issued before decision bases were recorded) renders exactly as issued: no new key, same bytes", () => {
    const record = legacyRecord({ family: "legacy", status: "approved" });
    const json = buildAdaptiveResearchJsonExport(record) as { governance: Record<string, unknown> };
    expect(json.governance).toEqual({ family: "legacy", status: "approved" });
    const a = renderAdaptiveResearchJsonV1(record);
    const b = renderAdaptiveResearchJsonV1(record);
    expect(a.sha256).toBe(b.sha256);
    expect(a.bytes.toString("utf8")).not.toContain("versionStateAtExport");
  });
});

describe("workspace approval counts (C): research approvals are never counted as verified current approvals", () => {
  const summary = {
    totals: [
      { family: "research", sourceSystem: "A", total: 10, automatedDenominator: 10, integrityAnomalies: 0 },
      { family: "claim_verification", sourceSystem: "A", total: 5, automatedDenominator: 5, integrityAnomalies: 0 },
    ],
    rows: [
      { family: "research", sourceSystem: "A", axis: "automated", storedField: "governanceStatus", storedStatus: "approved", normalizedOutcome: "cleared", count: 4 },
      { family: "research", sourceSystem: "A", axis: "automated", storedField: "governanceStatus", storedStatus: "blocked", normalizedOutcome: "blocked", count: 1 },
      { family: "research", sourceSystem: "A", axis: "human", storedField: "governanceStatus", storedStatus: "approved", humanDecision: "approved", count: 3 },
      { family: "claim_verification", sourceSystem: "A", axis: "automated", storedField: "governanceStatus", storedStatus: "approved", normalizedOutcome: "cleared", count: 5 },
      { family: "claim_verification", sourceSystem: "A", axis: "human", storedField: "governanceStatus", storedStatus: "approved", humanDecision: "approved", count: 2 },
    ],
    anomalies: [],
  } as never;
  it("research: automated and human approvals are 'recorded — report version not verified'; counts unchanged, no double count", () => {
    const [research, claims] = presentFamilies(summary);
    expect(research.automated.find((r) => r.outcome === "cleared")).toEqual({ outcome: "cleared", label: "Cleared by automated check — report version not verified", count: 4 });
    expect(research.human).toEqual([{ label: "Approval recorded — report version not verified", count: 3 }]);
    expect(research.automated.find((r) => r.outcome === "blocked")!.label).toBe("Blocked");
    expect(claims.human).toEqual([{ label: "Approved", count: 2 }]);
    expect(claims.automated.find((r) => r.outcome === "cleared")!.label).toBe("Cleared by automated check");
  });
  it("the cross-family rollup never labels a bucket that includes research as plain 'cleared'", () => {
    const cleared = rollupAutomatedOutcomes(summary).buckets.find((b) => b.outcome === "cleared")!;
    expect(cleared.count).toBe(9);
    expect(cleared.label).toBe("Cleared by automated check (research: report version not verified)");
  });
  it("an empty summary presents nothing (no fallback numbers)", () => {
    expect(presentFamilies({ totals: [], rows: [], anomalies: [] } as never)).toEqual([]);
  });
});

const UNBOUND = { bound: false } as const;

describe("legacy Team review decisions (A): own decision model", () => {
  it("research projection: never verified; superseded only on proof; claim projection: single-version", () => {
    const at = "2026-07-27T00:00:00.000Z";
    expect(teamReviewDecisionVersionState({ runId: "r", projectionCreatedAt: at, run: { synthesizedAt: "2026-07-26T00:00:00.000Z" }, newerProjectionExists: false, decisionBinding: UNBOUND })).toBe("unverified");
    // a bound research decision is never verified; a synthesis after the bound one proves it concerns an earlier version.
    const boundAt = (iso: string | null) => ({ bound: true as const, runSynthesizedAtMs: iso === null ? null : Date.parse(iso) });
    expect(teamReviewDecisionVersionState({ runId: "r", projectionCreatedAt: at, run: { synthesizedAt: "2026-07-26T00:00:00.000Z" }, newerProjectionExists: false, decisionBinding: boundAt("2026-07-26T00:00:00.000Z") })).toBe("unverified");
    expect(teamReviewDecisionVersionState({ runId: "r", projectionCreatedAt: at, run: { synthesizedAt: "2026-07-26T00:00:00.000Z" }, newerProjectionExists: false, decisionBinding: boundAt("2026-07-25T00:00:00.000Z") })).toBe("superseded");
    expect(teamReviewDecisionVersionState({ runId: "r", projectionCreatedAt: at, run: { synthesizedAt: "2026-07-26T00:00:00.000Z" }, newerProjectionExists: false, decisionBinding: boundAt(null) })).toBe("superseded");
    expect(teamReviewDecisionVersionState({ runId: "r", projectionCreatedAt: at, run: { synthesizedAt: "2026-07-28T00:00:00.000Z" }, newerProjectionExists: false, decisionBinding: UNBOUND })).toBe("superseded");
    expect(teamReviewDecisionVersionState({ runId: "r", projectionCreatedAt: at, run: null, newerProjectionExists: false, decisionBinding: UNBOUND })).toBe("unverified");
    expect(teamReviewDecisionVersionState({ runId: "r", projectionCreatedAt: at, run: {}, newerProjectionExists: true, decisionBinding: UNBOUND })).toBe("superseded");
    expect(teamReviewDecisionVersionState({ runId: "r", projectionCreatedAt: null, run: { synthesizedAt: "2026-07-28T00:00:00.000Z" }, newerProjectionExists: false, decisionBinding: UNBOUND })).toBe("unverified");
    expect(teamReviewDecisionVersionState({ runId: "r", projectionCreatedAt: "2026-02-31T00:00:00.000Z", run: { synthesizedAt: "2026-07-28T00:00:00.000Z" }, newerProjectionExists: false, decisionBinding: UNBOUND })).toBe("unverified");
    // single-version only by record type (a claim-verification link), never by a missing run link.
    // ...and only for a decision bound to the record (S5): an unbound (legacy) claim decision is unverified.
    expect(teamReviewDecisionVersionState({ runId: null, verificationId: "v-1", projectionCreatedAt: at, run: null, newerProjectionExists: false, decisionBinding: UNBOUND })).toBe("unverified");
    expect(teamReviewDecisionVersionState({ runId: null, verificationId: "v-1", projectionCreatedAt: at, run: null, newerProjectionExists: false, decisionBinding: { bound: true, runSynthesizedAtMs: null } })).toBe("verified");
    expect(teamReviewDecisionVersionState({ runId: null, projectionCreatedAt: at, run: null, newerProjectionExists: false, decisionBinding: { bound: true, runSynthesizedAtMs: null } })).toBe("unverified");
    expect(teamReviewDecisionVersionState({ runId: null, projectionCreatedAt: at, run: null, newerProjectionExists: false, decisionBinding: UNBOUND })).toBe("unverified");
    expect(teamReviewDecisionVersionState({ runId: undefined, verificationId: "", projectionCreatedAt: at, run: null, newerProjectionExists: false, decisionBinding: UNBOUND })).toBe("unverified");
  });
  it("labels: only a verified approval reads 'Approved'; rejections/escalations as recorded", () => {
    expect(teamReviewDecisionLabel("approved", "verified")).toBe("Approved");
    for (const s of [undefined, null, "unverified", "VERIFIED"]) expect(teamReviewDecisionLabel("approved", s)).toBe("Approved snapshot — not verified for the current report version");
    expect(teamReviewDecisionLabel("approved", "superseded")).toBe("Approved for an earlier version — not approved for the current report");
    expect(teamReviewDecisionLabel("rejected", "unverified")).toBe("Rejected");
    expect(teamReviewDecisionLabel("escalated", undefined)).toBe("Escalated");
  });
});

describe("C — the export history labels an issued file's status as status at issue (the file itself is unchanged)", () => {
  it("both export history lists prefix the issued label with 'Status at issue:' and the personal list states the distinction", () => {
    const fs = jest.requireActual("fs") as typeof import("fs");
    const personal = fs.readFileSync("components/adaptive/AdaptiveExportHistorySection.tsx", "utf8");
    const team = fs.readFileSync("components/workspace/projects/TeamResearchExport.tsx", "utf8");
    expect(personal).toContain("Status at issue: {governanceLabel(item.governanceStatusAtExport)}");
    expect(team).toContain("Status at issue: {governanceLabel(item.governanceStatusAtExport)}");
    expect(personal).toContain("Its status wording describes the report at the time of issue, not whether");
  });
});

describe("historical export integrity (preserve issued bytes; disclose any new rendition)", () => {
  const { regenerateHistoricalExport, exportIntegrityHeaders } = jest.requireActual("@/lib/adaptiveSchema/exportIssuanceIntegrity");
  const { createHash } = jest.requireActual("crypto");
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const fakeRender = async (r: { rendition?: unknown; governanceStatusAtExport: unknown }) => ({ bytes: Buffer.from(JSON.stringify({ g: r.governanceStatusAtExport, rendition: r.rendition ?? null })) });
  const issued = (fileHash: string | undefined) => ({ ...legacyRecord({ family: "legacy", status: "approved" }), exportMetadata: { ...(legacyRecord({ family: "legacy", status: "approved" }) as never as { exportMetadata: object }).exportMetadata, ...(fileHash !== undefined ? { fileHash } : {}) } });
  it("a re-render reproducing the stored issuance hash is served as the original, unmarked", async () => {
    const faithfulHash = sha((await fakeRender(issued(undefined) as never)).bytes);
    const r = await regenerateHistoricalExport(issued(faithfulHash) as never, fakeRender as never, "2026-12-04T00:00:00.000Z");
    expect(r.integrity).toBe("original_reproduced");
    expect(r.servedSha256).toBe(faithfulHash);
    expect(r.bytes.toString()).toContain('"rendition":null');
    expect(exportIntegrityHeaders(r)).toEqual({ "X-Export-Integrity": "original_reproduced", "X-Export-Served-Sha256": faithfulHash, "X-Export-Original-Sha256": faithfulHash, "X-Export-Governance-Status-Basis": "recorded_at_issuance", "X-Export-Current-Authorization": "not_asserted" });
  });
  it("a mismatch is never passed off as the original: a marked new rendition with its own hash; the issuance hash is kept", async () => {
    const stored = "a".repeat(64);
    const rec = issued(stored);
    const before = JSON.stringify(rec);
    const r = await regenerateHistoricalExport(rec as never, fakeRender as never, "2026-12-04T00:00:00.000Z");
    expect(r.integrity).toBe("new_rendition");
    expect(r.originalFileHash).toBe(stored);
    expect(r.servedSha256).not.toBe(stored);
    expect(r.servedSha256).toBe(sha(r.bytes));
    expect(r.bytes.toString()).toContain(`"originalFileHash":"${stored}"`);
    expect(JSON.stringify(rec)).toBe(before); // the stored record is never rewritten
  });
  it("no recorded issuance hash: a marked new rendition (nothing to reproduce against)", async () => {
    const r = await regenerateHistoricalExport(issued(undefined) as never, fakeRender as never);
    expect(r.integrity).toBe("new_rendition");
    expect(exportIntegrityHeaders(r)["X-Export-Original-Sha256"]).toBeUndefined();
  });
  it("issued wording: a document with no recorded basis renders the Production-issued label (history, not a current claim); screens stay fail-closed", () => {
    const { legacyDecisionLabel } = jest.requireActual("@/lib/governance/legacyDecisionLabels");
    expect(legacyDecisionLabel("approved", "unrecorded", null)).toEqual({ label: "Reviewed and approved", tone: "success" });
    expect(legacyDecisionLabel("blocked", "unrecorded", null)).toEqual({ label: "Blocked by policy", tone: "danger" });
    expect(legacyDecisionLabel("needs_review", "unrecorded", null).label).toBe("Needs review");
    expect(legacyDecisionLabel("approved", "unrecorded", null, "screen").label).toBe("Approval not verified for this report version — approval basis not recorded");
    expect(legacyDecisionLabel("blocked", "unrecorded", null, "screen").label).toBe("Blocked — basis not recorded");
    // A newly issued export always records its basis, so it never takes the historical wording.
    expect(legacyDecisionLabel("approved", "policy", "not_bound").label).not.toBe("Reviewed and approved");
  });
});

describe("a new rendition is a document generated now", () => {
  const { governanceStatusDisplay } = jest.requireActual("@/lib/adaptiveSchema/exportContentDerivation");
  const rendition = { renderedAt: "2026-12-05T00:00:00.000Z", originalFileHash: "a".repeat(64) };
  it("the faithful render keeps the issued wording; a rendition never says 'Reviewed and approved' / 'Blocked by policy' for an unrecorded basis", () => {
    const approved = legacyRecord({ family: "legacy", status: "approved" });
    expect(governanceStatusDisplay(approved).label).toBe("Reviewed and approved");
    expect(governanceStatusDisplay({ ...approved, rendition }).label).toBe("Approval not verified for this report version — approval basis not recorded");
    const blocked = legacyRecord({ family: "legacy", status: "blocked" });
    expect(governanceStatusDisplay(blocked).label).toBe("Blocked by policy");
    expect(governanceStatusDisplay({ ...blocked, rendition }).label).toBe("Blocked — basis not recorded");
  });
  it("a JSON rendition is marked inside the file (and schema-valid); the faithful JSON render is unchanged", () => {
    const record = legacyRecord({ family: "legacy", status: "approved" });
    const faithful = renderAdaptiveResearchJsonV1(record);
    const marked = renderAdaptiveResearchJsonV1({ ...record, rendition } as never);
    expect(faithful.bytes.toString("utf8")).not.toContain("rendition");
    expect(marked.sha256).not.toBe(faithful.sha256);
    const json = JSON.parse(marked.bytes.toString("utf8"));
    // machine-readable distinctions added to the rendition block.
    expect(json.export.rendition).toEqual({ kind: "new_rendition", renderedAt: rendition.renderedAt, originalFileHash: rendition.originalFileHash, governanceStatusBasis: "recorded_at_issuance", currentAuthorization: "not_asserted", notice: expect.stringContaining("Not the originally issued file") });
    expect(() => adaptiveResearchJsonExportV1Schema.parse(json)).not.toThrow();
  });
});
