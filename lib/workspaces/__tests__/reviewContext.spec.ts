/**
 * Approval Workflow, Phase 9B.6 — getReviewContext() tests. Plain,
 * non-transactional read fake (`.get()`/`.getAll()` only, no
 * runTransaction) since this module performs no writes.
 */

import { Timestamp } from "firebase-admin/firestore";

type StoredDoc = Record<string, unknown>;
const stores: Record<string, Map<string, StoredDoc>> = {
  runs: new Map(),
  humanReviewAssignment: new Map(),
  humanReviewPanel: new Map(),
  humanReviewVotes: new Map(),
  workspaceMemberships: new Map(),
  users: new Map(),
  // Order 4 Slice 2a — keyed `${workspaceId}::${idHash}` by the sub-collection fake below.
  sourceAuthority: new Map(),
};

function resetStores() {
  for (const store of Object.values(stores)) store.clear();
}

function asPersisted(data: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function subKey(parentId: string, subId: string): string {
  return `${parentId}::${subId}`;
}

function makeDocRef(collectionName: string, docId: string) {
  return {
    __collection: collectionName,
    __id: docId,
    collection: (subCollectionName: string) => ({
      doc: (subDocId: string) => {
        const key = subKey(docId, subDocId);
        return {
          __collection: subCollectionName,
          __id: key,
          get: async () => {
            const data = stores[subCollectionName].get(key);
            return { exists: data !== undefined, data: () => data, id: subDocId };
          },
        };
      },
    }),
    get: async () => {
      const data = stores[collectionName].get(docId);
      return { exists: data !== undefined, data: () => data, id: docId };
    },
  };
}

/** Order 4 Slice 2a — every getAll() batch, so "zero Source Standing reads" is asserted at the db boundary. */
const mockGetAllCalls: string[][] = [];
const mockAdminDb: any = {
  collection: (name: string) => ({
    doc: (docId: string) => makeDocRef(name, docId),
    where: (field: string, op: string, value: unknown) => {
      // Only used by getReviewerCandidates in a sibling test file; not needed here.
      throw new Error("where() not implemented in reviewContext fake");
    },
  }),
  getAll: async (...refs: { __collection: string; __id: string }[]) => {
    mockGetAllCalls.push(refs.map((r) => `${r.__collection}/${r.__id}`));
    return refs.map((ref) => {
      const data = stores[ref.__collection].get(ref.__id);
      return { exists: data !== undefined, data: () => data, id: ref.__id };
    });
  },
};

jest.mock("@/lib/firebase/admin", () => ({
  get adminDb() {
    return mockAdminDb;
  },
}));

jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

// Order 4 — SOURCE_PUBLISHER_CLASS_ENABLED defaults OFF here, so every pre-existing test
// runs exactly as before; the Order 4 block below turns it on explicitly.
let mockPublisherClassEnabled = false;
let mockSourceAuthorityMetadataEnabled = false;
jest.mock("@/lib/env", () => ({
  ...jest.requireActual("@/lib/env"),
  get SOURCE_PUBLISHER_CLASS_ENABLED() {
    return mockPublisherClassEnabled;
  },
  // Order 4 Slice 2a — defaults OFF so every pre-existing test is unchanged.
  get SOURCE_AUTHORITY_METADATA_ENABLED() {
    return mockSourceAuthorityMetadataEnabled;
  },
}));
const mockClassifySourcePublisher = jest.fn();
jest.mock("@/lib/sourceAuthority/classifySourcePublisher", () => {
  const actual = jest.requireActual("@/lib/sourceAuthority/classifySourcePublisher");
  return { classifySourcePublisher: (...a: unknown[]) => mockClassifySourcePublisher(...a) ?? actual.classifySourcePublisher(...a) };
});

import { computeMembershipId } from "@/lib/workspaces/membershipId";
import { buildAdaptiveHumanReviewVoteId } from "@/lib/governance/adaptiveHumanReviewVote";
import { getReviewContext, decisionReceiptSourceLinks } from "@/lib/workspaces/reviewContext";
import * as reviewContextModule from "@/lib/workspaces/reviewContext";
import { classifySourcePublisher as classifierAsSeenByReviewContext } from "@/lib/sourceAuthority/classifySourcePublisher";
import { readFileSync } from "fs";
import { join } from "path";
import { normalizeSourceUrls } from "@/lib/adaptiveSchema/sourceUrlNormalization";
import type { WorkspaceReviewCandidate } from "@/lib/workspaces/workspaceReviewEligibility";

const WS_ID = "ws-1";
const OTHER_WS_ID = "ws-2";
const OWNER_UID = "owner-1";
const ADMIN_UID = "admin-1";
const MEMBER_UID = "member-1";
const REVIEWER_UID = "reviewer-1";
const REVIEWER2_UID = "reviewer-2";
const VIEWER_UID = "viewer-1";
const CREATOR_UID = "creator-1";
const RUN_ID = "run-1";
const NOW = Timestamp.now();
const GOVERNANCE_UPDATED_AT = "2026-08-01T00:00:00.000Z";

function seedMembership(uid: string, role: string, workspaceId: string = WS_ID, overrides: Record<string, unknown> = {}) {
  const id = computeMembershipId(workspaceId, uid);
  const status = (overrides.status as string | undefined) ?? "active";
  stores.workspaceMemberships.set(
    id,
    asPersisted({ schemaVersion: 1, id, workspaceId, uid, role, status: "active", createdAt: NOW, updatedAt: NOW, invitedByUserId: null, removedAt: status === "removed" ? NOW : null, removedByUserId: status === "removed" ? OWNER_UID : null, ...overrides })
  );
}

function validGovernanceRecord(overrides: Record<string, unknown> = {}) {
  return asPersisted({
    version: 1,
    schemaId: "decision_support",
    answerShape: "decision_support_view",
    adaptiveOutputVersion: 1,
    humanReview: { status: "unreviewed" },
    decisionReceipt: { conclusion: "x", basis: [], assumptions: [], uncertainties: [], limitations: [], sources: [], sourceBacked: true, humanReviewNeeded: false },
    createdAt: GOVERNANCE_UPDATED_AT,
    updatedAt: GOVERNANCE_UPDATED_AT,
    ...overrides,
  });
}

function seedRun(overrides: Record<string, unknown> = {}) {
  stores.runs.set(RUN_ID, asPersisted({ userId: CREATOR_UID, workspaceId: WS_ID, projectId: null, question: "What is the outlook?", createdAt: NOW, governanceRecord: validGovernanceRecord(), ...overrides }));
}

/** Minimal valid PersistedAdaptiveOutputV1 shape (decision_support) — enough to pass parsePersistedAdaptiveOutput()'s structural check, so getReviewContext() can read `meta.totalModels`/`meta.modelsWithUsableOutput` for the Phase 10D.1/10D.1C Review Overview. Deliberately does NOT accept a `successfulModels` override — that field is never read by the (corrected) Review Overview builder. */
function validAdaptiveOutput(overrides: { totalModels?: number; modelsWithUsableOutput?: number } = {}) {
  return asPersisted({
    version: 1,
    schemaId: "decision_support",
    answerShape: "decision_support_view",
    classification: { queryType: "decision_support" },
    meta: {
      ...(overrides.totalModels !== undefined ? { totalModels: overrides.totalModels } : {}),
      ...(overrides.modelsWithUsableOutput !== undefined ? { modelsWithUsableOutput: overrides.modelsWithUsableOutput } : {}),
    },
    generatedAt: "2026-08-01T00:00:00.000Z",
    result: { decisionQuestion: "x", options: [], recommendation: {}, totalModels: overrides.totalModels ?? 0 },
  });
}

function seedAssignment(overrides: Record<string, unknown> = {}) {
  stores.humanReviewAssignment.set(
    `${RUN_ID}::current`,
    asPersisted({ schemaVersion: 1, teamId: null, runId: RUN_ID, assignedReviewerUserId: REVIEWER_UID, assignedAt: "2026-07-01T00:00:00.000Z", assignedByUserId: OWNER_UID, updatedAt: "2026-07-01T00:00:00.000Z", updatedByUserId: OWNER_UID, revision: 1, workspaceId: WS_ID, projectId: null, dueAt: null, ...overrides })
  );
}

function seedPanel(overrides: Record<string, unknown> = {}) {
  stores.humanReviewPanel.set(
    `${RUN_ID}::current`,
    asPersisted({
      schemaVersion: 1,
      kind: "adaptive_review_panel",
      teamId: null,
      runId: RUN_ID,
      mode: "majority_quorum",
      reviewerUserIds: [OWNER_UID, ADMIN_UID].sort(),
      requiredReviewerCount: 2,
      quorum: 2,
      status: "open",
      revision: 1,
      createdAt: "2026-08-01T00:00:00.000Z",
      createdByUserId: OWNER_UID,
      updatedAt: "2026-08-01T00:00:00.000Z",
      updatedByUserId: OWNER_UID,
      workspaceId: WS_ID,
      projectId: null,
      ...overrides,
    })
  );
}

function seedVote(reviewerUserId: string, revision: number, overrides: Record<string, unknown> = {}) {
  const voteId = buildAdaptiveHumanReviewVoteId(revision, reviewerUserId);
  stores.humanReviewVotes.set(
    `${RUN_ID}::${voteId}`,
    asPersisted({ schemaVersion: 1, kind: "adaptive_human_review_vote", teamId: null, runId: RUN_ID, panelRevision: revision, reviewerUserId, status: "approved", commentPresent: false, conditionsCount: 0, submittedAt: "2026-08-02T00:00:00.000Z", ...overrides })
  );
}

function seedUser(uid: string, overrides: Record<string, unknown> = {}) {
  stores.users.set(uid, { name: "", email: "", ...overrides });
}

function candidate(uid: string, role: string, status: "active" | "removed" = "active"): WorkspaceReviewCandidate {
  return { uid, workspaceId: WS_ID, role: role as any, status };
}

beforeEach(() => {
  resetStores();
  seedMembership(OWNER_UID, "owner");
  seedMembership(ADMIN_UID, "admin");
  seedMembership(MEMBER_UID, "member");
  seedMembership(REVIEWER_UID, "reviewer");
  seedMembership(REVIEWER2_UID, "reviewer");
  seedMembership(VIEWER_UID, "viewer");
  seedMembership(CREATOR_UID, "member");
  seedRun();
});

function call(uid: string, role: string, approvalAdmitted: boolean) {
  return getReviewContext({ workspaceId: WS_ID, runId: RUN_ID, uid, callerCandidate: candidate(uid, role), approvalAdmitted });
}

describe("getReviewContext — normal mode, concealment", () => {
  it("normal mode, unreviewed unassigned run: returns full context", async () => {
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.run.runId).toBe(RUN_ID);
    expect(result.context.review.status).toBe("unreviewed");
    expect(result.context.assignment).toBeNull();
    expect(result.context.panel).toBeNull();
    expect(result.context.viewer.mode).toBe("normal");
  });

  it("run not found: concealed run_not_found", async () => {
    stores.runs.delete(RUN_ID);
    const result = await call(OWNER_UID, "owner", true);
    expect(result).toEqual({ status: "run_not_found" });
  });

  it("wrong workspace: concealed run_not_found", async () => {
    seedRun({ workspaceId: OTHER_WS_ID });
    const result = await call(OWNER_UID, "owner", true);
    expect(result).toEqual({ status: "run_not_found" });
  });

  it("Personal (no workspaceId): concealed run_not_found", async () => {
    seedRun({ workspaceId: undefined });
    const result = await call(OWNER_UID, "owner", true);
    expect(result).toEqual({ status: "run_not_found" });
  });
});

describe("getReviewContext — decisionReceipt projection (10C.4A-U2)", () => {
  it("Reviewer receives the projected decisionReceipt, field-for-field from governanceRecord.decisionReceipt", async () => {
    seedRun({
      governanceRecord: validGovernanceRecord({
        decisionReceipt: {
          conclusion: "Overall risk is moderate.",
          basis: ["Historical incident rate"],
          assumptions: ["Mitigations remain funded"],
          uncertainties: ["Long-tail vendor risk"],
          limitations: ["One model did not return usable output"],
          sources: ["https://example.com/internal-report"],
          sourceBacked: true,
          humanReviewNeeded: true,
        },
      }),
    });
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.decisionReceipt).toEqual({
      conclusion: "Overall risk is moderate.",
      basis: ["Historical incident rate"],
      assumptions: ["Mitigations remain funded"],
      uncertainties: ["Long-tail vendor risk"],
      limitations: ["One model did not return usable output"],
      sources: [{ url: "https://example.com/internal-report", hostname: "example.com" }],
      sourceBacked: true,
      humanReviewNeeded: true,
      schemaId: "decision_support", // Item 6A N2: the frozen record's own schemaId (see the projection test below)
    });
  });

  it("Phase 10D.1: sources is projected, normalized to genuine http(s) links only — a plain-text label (not a URL) is dropped, never sent to the client as a broken link", async () => {
    seedRun({
      governanceRecord: validGovernanceRecord({
        decisionReceipt: {
          conclusion: "Overall risk is moderate.",
          basis: [],
          assumptions: [],
          uncertainties: [],
          limitations: [],
          sources: ["internal-report-1", "https://example.com/a"],
          sourceBacked: true,
          humanReviewNeeded: true,
        },
      }),
    });
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.decisionReceipt.sources).toEqual([{ url: "https://example.com/a", hostname: "example.com" }]);
  });

  it("Phase 10D.1: sources projects to an empty array (not omitted) when the canonical receipt has no sources", async () => {
    seedRun({
      governanceRecord: validGovernanceRecord({
        decisionReceipt: {
          conclusion: "Overall risk is moderate.",
          basis: [],
          assumptions: [],
          uncertainties: [],
          limitations: [],
          sources: [],
          sourceBacked: false,
          humanReviewNeeded: true,
        },
      }),
    });
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.decisionReceipt.sources).toEqual([]);
  });

  it("Viewer receives the identical projected decisionReceipt — this function never gates content by role (research.read enforcement lives upstream at the route, unchanged by this projection)", async () => {
    const resultReviewer = await call(REVIEWER_UID, "reviewer", true);
    const resultViewer = await call(VIEWER_UID, "viewer", true);
    expect(resultReviewer.status).toBe("ok");
    expect(resultViewer.status).toBe("ok");
    if (resultReviewer.status !== "ok" || resultViewer.status !== "ok") return;
    expect(resultViewer.context.decisionReceipt).toEqual(resultReviewer.context.decisionReceipt);
  });

  it("adds zero additional Firestore reads — decisionReceipt comes from the already-loaded governanceRecord, not a separate fetch", async () => {
    const readsBefore = stores.runs.get(RUN_ID);
    expect(readsBefore).toBeDefined();
    // The run doc is read exactly once by getReviewContext (runRef.get());
    // decisionReceipt is derived from that same already-parsed record — no
    // new collection is touched to populate it. Proven structurally: the
    // fake store never registers a decisionReceipt-specific collection at
    // all (see `stores` above — only runs/humanReviewAssignment/
    // humanReviewPanel/humanReviewVotes/workspaceMemberships/users exist),
    // so a hypothetical extra fetch would throw "not implemented" rather
    // than silently succeed.
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
  });

  // Item 6A (R2 N2, owner-authorized 2026-11-23): the projection adds ONE field, the frozen record's own system-written
  // `schemaId` (already exposed by the personal and Team review routes), so the legacy-provenance notice is gated on
  // trusted structure instead of Receipt text. Still nothing else.
  it("does not expose unrelated governanceRecord/internal fields alongside decisionReceipt (exactly the 8 projected fields + the record's schemaId, nothing else)", async () => {
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(Object.keys(result.context.decisionReceipt).sort()).toEqual([
      "assumptions",
      "basis",
      "conclusion",
      "humanReviewNeeded",
      "limitations",
      "schemaId",
      "sourceBacked",
      "sources",
      "uncertainties",
    ]);
  });
});

describe("getReviewContext — reviewOverview (Phase 10D.1, corrected 10D.1C)", () => {
  it("includes the question and model-participation counts, using modelsWithUsableOutput (schema-validated), never a connector-success-only count", async () => {
    seedRun({ adaptiveOutput: validAdaptiveOutput({ totalModels: 4, modelsWithUsableOutput: 3 }) });
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.reviewOverview).toContain('"What is the outlook?"');
    expect(result.context.reviewOverview).toContain("Of 4 models attempted, 3 produced usable results.");
  });

  it("reports 0 usable when every model connector-succeeded but none passed schema validation — never overstates via a looser metric", async () => {
    seedRun({ adaptiveOutput: validAdaptiveOutput({ totalModels: 4, modelsWithUsableOutput: 0 }) });
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.reviewOverview).toContain("Of 4 models attempted, 0 produced usable results.");
  });

  it("handles exactly one attempted/usable model without misplural", async () => {
    seedRun({ adaptiveOutput: validAdaptiveOutput({ totalModels: 1, modelsWithUsableOutput: 1 }) });
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.reviewOverview).toContain("Of 1 model attempted, 1 produced a usable result.");
  });

  it("omits the model-participation sentence entirely (never fabricates a count) when adaptiveOutput is absent — the common case for a run with no Milestone 2 persisted output", async () => {
    seedRun(); // no adaptiveOutput field at all
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.reviewOverview).not.toMatch(/model/i);
    expect(result.context.reviewOverview).toContain('"What is the outlook?"');
  });

  it("omits the model-participation sentence when adaptiveOutput is malformed/corrupted — fails closed to 'unknown count', never a guessed 0", async () => {
    seedRun({ adaptiveOutput: { version: 1, schemaId: "not_a_real_schema" } });
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.reviewOverview).not.toMatch(/model/i);
  });

  it("historical fallback: totalModels present but modelsWithUsableOutput absent (legacy pre-Milestone-2 envelope) — degrades to attempted-only, never substitutes a different metric under 'usable'", async () => {
    seedRun({ adaptiveOutput: validAdaptiveOutput({ totalModels: 4 }) });
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.reviewOverview).toContain("A panel of 4 models was attempted for this review.");
    expect(result.context.reviewOverview).not.toMatch(/usable/i);
  });

  it("Phase 10D.1C2: a short conclusion's real result direction IS included in the overview (not substituted with a sourceBacked-only status), and the same full conclusion is also present unabridged in decisionReceipt for Panel Conclusion rendering", async () => {
    seedRun({
      governanceRecord: validGovernanceRecord({
        decisionReceipt: { conclusion: "Go: Option A.", basis: [], assumptions: [], uncertainties: [], limitations: [], sources: [], sourceBacked: true, humanReviewNeeded: true },
      }),
    });
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.reviewOverview).toContain("The panel's finding: Go: Option A.");
    expect(result.context.reviewOverview).toContain("This result was flagged for human review.");
    // The full conclusion also appears, unabridged, in decisionReceipt.conclusion — the source of "Panel Conclusion" rendering (a short conclusion legitimately appears in both places; see reviewOverviewBuilder.ts's non-redundancy contract for why this overlap is accepted for short conclusions specifically).
    expect(result.context.decisionReceipt.conclusion).toBe("Go: Option A.");
  });

  it("Phase 10D.1C2: a genuinely multi-sentence conclusion is still NOT reproduced in full in the overview — only its first sentence is excerpted", async () => {
    const conclusion = "Remote work modestly reduces measured productivity overall. However, effects vary substantially by industry and task type.";
    seedRun({
      governanceRecord: validGovernanceRecord({
        decisionReceipt: { conclusion, basis: [], assumptions: [], uncertainties: [], limitations: [], sources: [], sourceBacked: true, humanReviewNeeded: false },
      }),
    });
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.reviewOverview).not.toContain(conclusion);
    expect(result.context.reviewOverview).toContain("The panel's finding begins: Remote work modestly reduces measured productivity overall.");
    expect(result.context.decisionReceipt.conclusion).toBe(conclusion);
  });

  it("is identical for Reviewer and Viewer — presentation-only, never role-gated", async () => {
    seedRun({ adaptiveOutput: validAdaptiveOutput({ totalModels: 3, modelsWithUsableOutput: 2 }) });
    const resultReviewer = await call(REVIEWER_UID, "reviewer", true);
    const resultViewer = await call(VIEWER_UID, "viewer", true);
    expect(resultReviewer.status).toBe("ok");
    expect(resultViewer.status).toBe("ok");
    if (resultReviewer.status !== "ok" || resultViewer.status !== "ok") return;
    expect(resultViewer.context.reviewOverview).toBe(resultReviewer.context.reviewOverview);
  });
});

describe("getReviewContext — current review detail (§58)", () => {
  it("changes_requested with comment: comment IS included in review-context", async () => {
    seedRun({ governanceRecord: validGovernanceRecord({ humanReview: { status: "changes_requested", reviewedAt: GOVERNANCE_UPDATED_AT, comment: "Please add sources.", reviewerId: OWNER_UID } }) });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.review.comment).toBe("Please add sources.");
  });

  it("approved_with_conditions: conditions ARE included", async () => {
    seedRun({ governanceRecord: validGovernanceRecord({ humanReview: { status: "approved_with_conditions", reviewedAt: GOVERNANCE_UPDATED_AT, conditions: ["Add a citation"] } }) });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.review.conditions).toEqual(["Add a citation"]);
  });

  it("decidedVia passed through unmodified when present, distinguishing override from ordinary/panel decisions", async () => {
    seedRun({ governanceRecord: validGovernanceRecord({ humanReview: { status: "approved", reviewedAt: GOVERNANCE_UPDATED_AT, decidedVia: "multi_reviewer_owner_override" } }) });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.review.decidedVia).toBe("multi_reviewer_owner_override");
  });
});

describe("getReviewContext — Phase 9B.6-R1C: governanceUpdatedAt OCC token", () => {
  it("exposes the exact canonical governanceRecord.updatedAt value, unsynthesized", async () => {
    seedRun({ governanceRecord: validGovernanceRecord({ updatedAt: "2026-08-09T12:00:00.000Z" }) });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.review.governanceUpdatedAt).toBe("2026-08-09T12:00:00.000Z");
  });

  it("decision-UI sufficiency: an assigned reviewer's context carries governanceUpdatedAt usable as review-decision's expectedUpdatedAt, with no additional read", async () => {
    seedAssignment({ assignedReviewerUserId: REVIEWER_UID });
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.canSubmitDecision).toBe(true);
    expect(result.context.review.governanceUpdatedAt).toBe(GOVERNANCE_UPDATED_AT);
  });

  it("resubmit-UI sufficiency: a changes_requested context carries governanceUpdatedAt usable as review-resubmit's expectedUpdatedAt", async () => {
    seedRun({ governanceRecord: validGovernanceRecord({ humanReview: { status: "changes_requested", reviewedAt: GOVERNANCE_UPDATED_AT, comment: "fix" } }) });
    const result = await call(CREATOR_UID, "member", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.canResubmit).toBe(true);
    expect(result.context.review.governanceUpdatedAt).toBe(GOVERNANCE_UPDATED_AT);
  });

  it("finalize-UI sufficiency: an open, quorum-ready panel context carries governanceUpdatedAt (expectedGovernanceUpdatedAt) AND panel.revision together", async () => {
    seedPanel({ status: "open", revision: 1, reviewerUserIds: [OWNER_UID, ADMIN_UID].sort() });
    seedVote(OWNER_UID, 1, { status: "approved" });
    seedVote(ADMIN_UID, 1, { status: "approved" });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.canFinalize).toBe(true);
    expect(result.context.review.governanceUpdatedAt).toBe(GOVERNANCE_UPDATED_AT);
    expect(result.context.panel?.revision).toBe(1);
  });

  it("override-UI sufficiency: an override-eligible context carries governanceUpdatedAt (expectedGovernanceUpdatedAt) AND panel.revision together", async () => {
    seedPanel({ status: "open", revision: 1 });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.canOverride).toBe(true);
    expect(result.context.review.governanceUpdatedAt).toBe(GOVERNANCE_UPDATED_AT);
    expect(result.context.panel?.revision).toBe(1);
  });

  it("never synthesized from an unrelated timestamp (assignment.updatedAt/panel.updatedAt/reviewedAt all differ from the true source)", async () => {
    seedRun({ governanceRecord: validGovernanceRecord({ updatedAt: "2026-08-09T12:00:00.000Z", humanReview: { status: "unreviewed" } }) });
    seedAssignment({ updatedAt: "2020-01-01T00:00:00.000Z" });
    seedPanel({ status: "cancelled", updatedAt: "2021-01-01T00:00:00.000Z" });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.review.governanceUpdatedAt).toBe("2026-08-09T12:00:00.000Z");
  });
});

describe("getReviewContext — §59 assigned reviewer canSubmitDecision", () => {
  it("unreviewed + actionable assignment to caller + eligible + no panel: canSubmitDecision = true", async () => {
    seedAssignment({ assignedReviewerUserId: REVIEWER_UID });
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.canSubmitDecision).toBe(true);
  });
});

describe("getReviewContext — §60 manager does not become reviewer", () => {
  it("manager with reviews.manage but assignment names someone else: canSubmitDecision = false", async () => {
    seedAssignment({ assignedReviewerUserId: REVIEWER_UID });
    const result = await call(ADMIN_UID, "admin", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.canSubmitDecision).toBe(false);
    expect(result.context.viewer.canManageAssignment).toBe(true);
  });
});

describe("getReviewContext — §61 self-review", () => {
  it("assignment corruptly names creator: canSubmitDecision = false regardless of capability", async () => {
    seedAssignment({ assignedReviewerUserId: CREATOR_UID });
    const result = await call(CREATOR_UID, "member", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.canSubmitDecision).toBe(false);
  });

  it("Owner may still have canOverride true for their own artifact, independent of self-review guard", async () => {
    seedRun({ userId: OWNER_UID });
    seedPanel({ status: "open", reviewerUserIds: [ADMIN_UID, MEMBER_UID].sort() });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.canOverride).toBe(true);
  });
});

describe("getReviewContext — §62 open panel forces single-review flags false", () => {
  it("open panel: canManageAssignment, canSubmitDecision, canCreatePanel all false", async () => {
    seedPanel({ status: "open" });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.canManageAssignment).toBe(false);
    expect(result.context.viewer.canSubmitDecision).toBe(false);
    expect(result.context.viewer.canCreatePanel).toBe(false);
  });
});

describe("getReviewContext — §63 CRITICAL: finalized panel fallback", () => {
  it("finalized panel + unreviewed + valid active assignment to caller: canSubmitDecision = true (never open||finalized suppression)", async () => {
    seedPanel({ status: "finalized", revision: 2, finalizedAt: "2026-08-05T00:00:00.000Z", updatedAt: "2026-08-05T00:00:00.000Z", finalizedByUserId: OWNER_UID, finalStatus: "changes_requested", finalDecisionId: "panel_workspace_dec_x", aggregationPolicyVersion: 1 });
    seedAssignment({ assignedReviewerUserId: REVIEWER_UID, revision: 1 });
    const result = await call(REVIEWER_UID, "reviewer", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.canSubmitDecision).toBe(true);
    expect(result.context.panel?.status).toBe("finalized");
    expect(result.context.viewer.canReconfigurePanel).toBe(false);
    expect(result.context.viewer.canVote).toBe(false);
  });
});

describe("getReviewContext — §64 post-resubmission manager", () => {
  it("finalized panel, no active assignment, manager: canManageAssignment = true, canCreatePanel = false", async () => {
    seedPanel({ status: "finalized", revision: 2, finalizedAt: "2026-08-05T00:00:00.000Z", updatedAt: "2026-08-05T00:00:00.000Z", finalizedByUserId: OWNER_UID, finalStatus: "changes_requested", finalDecisionId: "panel_workspace_dec_x", aggregationPolicyVersion: 1 });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.canManageAssignment).toBe(true);
    // A panel document EXISTS (finalized) -> canCreatePanel is false because
    // this backend's own putWorkspaceReviewPanel() never reopens ANY
    // non-open current panel, finalized or cancelled alike.
    expect(result.context.viewer.canCreatePanel).toBe(false);
  });
});

describe("getReviewContext — §65 cancelled panel", () => {
  it("cancelled panel does not block ordinary assignment management; matches backend's own never-reopen semantics for panel creation too", async () => {
    seedPanel({ status: "cancelled", revision: 2 });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.canManageAssignment).toBe(true);
    expect(result.context.viewer.canCreatePanel).toBe(false);
    expect(result.context.viewer.canReconfigurePanel).toBe(false);
  });
});

describe("getReviewContext — §66 drain with open panel", () => {
  it("Approval not admitted + open panel exists: viewer.mode = drain, new-work flags false, drain-eligible flags follow state", async () => {
    seedPanel({ status: "open", reviewerUserIds: [OWNER_UID, ADMIN_UID].sort() });
    const result = await call(OWNER_UID, "owner", false);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.mode).toBe("drain");
    expect(result.context.viewer.canManageAssignment).toBe(false);
    expect(result.context.viewer.canSubmitDecision).toBe(false);
    expect(result.context.viewer.canResubmit).toBe(false);
    expect(result.context.viewer.canCreatePanel).toBe(false);
    expect(result.context.viewer.canReconfigurePanel).toBe(false);
    // Drain-eligible: manager may still cancel; eligible non-voted reviewer may still vote.
    expect(result.context.viewer.canCancelPanel).toBe(true);
  });

  it("drain mode, eligible current panel reviewer who has not voted: canVote = true", async () => {
    seedPanel({ status: "open", reviewerUserIds: [OWNER_UID, ADMIN_UID].sort() });
    const result = await call(ADMIN_UID, "admin", false);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.canVote).toBe(true);
  });
});

describe("getReviewContext — §67 no panel + not admitted: concealed, never drain", () => {
  it("assignment exists, no panel, Approval not admitted: concealed not_admitted, never drain", async () => {
    seedAssignment({ assignedReviewerUserId: REVIEWER_UID });
    const result = await call(OWNER_UID, "owner", false);
    expect(result).toEqual({ status: "not_admitted" });
  });

  it("unreviewed run, no panel, no assignment, Approval not admitted: concealed not_admitted", async () => {
    const result = await call(OWNER_UID, "owner", false);
    expect(result).toEqual({ status: "not_admitted" });
  });

  it("changes_requested without panel, Approval not admitted: concealed not_admitted (never drain-admitted on status alone)", async () => {
    seedRun({ governanceRecord: validGovernanceRecord({ humanReview: { status: "changes_requested", reviewedAt: GOVERNANCE_UPDATED_AT, comment: "fix" } }) });
    const result = await call(OWNER_UID, "owner", false);
    expect(result).toEqual({ status: "not_admitted" });
  });
});

describe("getReviewContext — panel reviewer identity", () => {
  it("panel reviewers resolved to safe display names, never raw UIDs", async () => {
    seedPanel({ status: "open", reviewerUserIds: [OWNER_UID, ADMIN_UID].sort() });
    seedUser(OWNER_UID, { name: "Olivia Owner" });
    seedUser(ADMIN_UID, { name: "Andy Admin" });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    const names = result.context.panel!.reviewers.map((r) => r.displayName).sort();
    expect(names).toEqual(["Andy Admin", "Olivia Owner"]);
  });

  it("Phase 9B.6-R1C CRITICAL: a corrupted panel reviewer list naming an arbitrary foreign UID never discloses that user's real global identity", async () => {
    const foreignUid = "foreign-app-user-with-no-workspace-relationship";
    seedPanel({ status: "open", reviewerUserIds: [OWNER_UID, foreignUid].sort() });
    seedUser(OWNER_UID, { name: "Olivia Owner" });
    // Deliberately NO seedMembership() for foreignUid — but it DOES have a
    // real, resolvable global profile.
    seedUser(foreignUid, { name: "Private Other User" });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    const foreignReviewer = result.context.panel!.reviewers.find((r) => r.uid === foreignUid);
    expect(foreignReviewer).toBeDefined();
    expect(foreignReviewer!.displayName).toBe("Reviewer unavailable");
    expect(foreignReviewer!.displayName).not.toBe("Private Other User");
    // Stable machine uid is still present (needed for reconfiguration/candidate preselection).
    expect(foreignReviewer!.uid).toBe(foreignUid);
    // The legitimate member's own identity is unaffected.
    const ownerReviewer = result.context.panel!.reviewers.find((r) => r.uid === OWNER_UID);
    expect(ownerReviewer!.displayName).toBe("Olivia Owner");
  });

  it("hasVoted reflects only the CURRENT panel revision, never an old-revision vote", async () => {
    seedPanel({ status: "open", revision: 2, reviewerUserIds: [OWNER_UID, ADMIN_UID].sort() });
    seedVote(OWNER_UID, 1, { status: "approved" }); // old revision — must not count
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.hasVoted).toBe(false);
  });

  it("hasVoted = true for a current-revision vote", async () => {
    seedPanel({ status: "open", revision: 1, reviewerUserIds: [OWNER_UID, ADMIN_UID].sort() });
    seedVote(OWNER_UID, 1, { status: "approved" });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.hasVoted).toBe(true);
    expect(result.context.viewer.canVote).toBe(false); // already voted
  });
});

describe("getReviewContext — assignment identity + staleness", () => {
  it("removed assignee: state stale, safe display fallback, never actionable", async () => {
    seedAssignment({ assignedReviewerUserId: REVIEWER2_UID });
    seedMembership(REVIEWER2_UID, "reviewer", WS_ID, { status: "removed" });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.assignment?.state).toBe("stale");
    expect(result.context.assignment?.assignedReviewerDisplayName).toBe("Reviewer unavailable");
  });

  it("Phase 9B.6-R1C CRITICAL: corrupted assignment naming an arbitrary foreign UID never discloses that user's real global identity", async () => {
    const foreignUid = "foreign-app-user-with-no-workspace-relationship";
    seedAssignment({ assignedReviewerUserId: foreignUid });
    // Deliberately NO seedMembership() for foreignUid — but it DOES have a
    // real, resolvable global profile.
    seedUser(foreignUid, { name: "Private Other User" });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.assignment?.state).toBe("stale");
    expect(result.context.assignment?.assignedReviewerDisplayName).toBe("Reviewer unavailable");
    expect(result.context.assignment?.assignedReviewerDisplayName).not.toBe("Private Other User");
    // Stable machine uid is still present.
    expect(result.context.assignment?.assignedReviewerUserId).toBe(foreignUid);
  });
});

describe("getReviewContext — Phase 9B.7: assignmentRevision is independent of assignment presentation", () => {
  it("never assigned (no assignment document at all): assignment null, assignmentRevision 0", async () => {
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.assignment).toBeNull();
    expect(result.context.assignmentRevision).toBe(0);
  });

  it("active assignment: assignmentRevision matches the persisted document's revision", async () => {
    seedAssignment({ revision: 1 });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.assignment?.assignedReviewerUserId).toBe(REVIEWER_UID);
    expect(result.context.assignmentRevision).toBe(1);
  });

  it("Phase 9B.7 CORE FIX: cleared assignment (assignedReviewerUserId null, persisted revision nonzero) -> assignment null, but assignmentRevision exposes the true nonzero revision", async () => {
    seedAssignment({ assignedReviewerUserId: null, revision: 2 });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.assignment).toBeNull();
    expect(result.context.assignmentRevision).toBe(2);
  });

  it("stale assignment (assignee no longer eligible): assignmentRevision still matches the persisted document's revision", async () => {
    seedAssignment({ assignedReviewerUserId: REVIEWER2_UID, revision: 3 });
    seedMembership(REVIEWER2_UID, "reviewer", WS_ID, { status: "removed" });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.assignment?.state).toBe("stale");
    expect(result.context.assignmentRevision).toBe(3);
  });

  it("persisted assignment document with a malformed revision -> read_failed, never fabricates assignmentRevision 0", async () => {
    seedAssignment({ revision: "not-a-number" as unknown as number });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("read_failed");
  });
});

describe("getReviewContext — quorum-driven canFinalize", () => {
  it("quorum met (ready): canFinalize = true for a manager", async () => {
    seedPanel({ status: "open", revision: 1, reviewerUserIds: [OWNER_UID, ADMIN_UID].sort() });
    seedVote(OWNER_UID, 1, { status: "approved" });
    seedVote(ADMIN_UID, 1, { status: "approved" });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.panel?.voteSummary).toEqual({ submittedCount: 2, aggregationState: "ready" });
    expect(result.context.viewer.canFinalize).toBe(true);
  });

  it("quorum not met (waiting): canFinalize = false", async () => {
    seedPanel({ status: "open", revision: 1, reviewerUserIds: [OWNER_UID, ADMIN_UID].sort() });
    seedVote(OWNER_UID, 1, { status: "approved" });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.viewer.canFinalize).toBe(false);
  });

  it("Phase 9C.3-R1C PERMANENT REGRESSION: old-revision votes (which would satisfy quorum if miscounted) never contaminate current-revision progress/canFinalize", async () => {
    // Panel is currently at revision 2, quorum 2. Two OLD-revision (1) votes
    // exist — enough to satisfy quorum=2 on their own if miscounted — plus
    // exactly ONE current-revision (2) vote. If the old votes ever leaked
    // into current progress, submittedCount would read 3 (or 2, satisfying
    // quorum) and canFinalize would incorrectly become true.
    seedPanel({ status: "open", revision: 2, reviewerUserIds: [OWNER_UID, ADMIN_UID].sort() });
    seedVote(OWNER_UID, 1, { status: "rejected" });
    seedVote(ADMIN_UID, 1, { status: "rejected" });
    seedVote(OWNER_UID, 2, { status: "approved" });
    const result = await call(OWNER_UID, "owner", true);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.context.panel?.voteSummary).toEqual({ submittedCount: 1, aggregationState: "waiting" });
    expect(result.context.viewer.canFinalize).toBe(false);
  });
});

describe("Order 4 — Source Publisher Class on the Decision Receipt sources", () => {
  /** Labels, duplicates (incl. a whitespace variant), a credential-bearing URL (still displayed today), a government URL, a platform URL, localhost, a non-http scheme. */
  const RAW = [
    "NIST glossary",
    "https://www.sec.gov/cgi-bin/browse-edgar",
    "https://en.wikipedia.org/wiki/Inflation",
    "  https://www.sec.gov/cgi-bin/browse-edgar  ",
    "https://user:pw@www.cdc.gov/x",
    "official government report",
    "http://localhost/admin",
    "javascript:alert(1)",
    "https://www.reuters.com/world/x",
  ];
  /** The exact payload this fixture produced BEFORE Order 4 (normalizeSourceUrls at fae12ec6), as serialized JSON. */
  const BASELINE_JSON =
    '[{"url":"https://www.sec.gov/cgi-bin/browse-edgar","hostname":"www.sec.gov"},{"url":"https://en.wikipedia.org/wiki/Inflation","hostname":"en.wikipedia.org"},{"url":"https://user:pw@www.cdc.gov/x","hostname":"www.cdc.gov"},{"url":"http://localhost/admin","hostname":"localhost"},{"url":"https://www.reuters.com/world/x","hostname":"www.reuters.com"}]';
  const receipt = (sources: string[]) => ({ conclusion: "Overall risk is moderate.", basis: [], assumptions: [], uncertainties: [], limitations: [], sources, sourceBacked: true, humanReviewNeeded: true });

  beforeEach(() => {
    mockPublisherClassEnabled = false;
    mockClassifySourcePublisher.mockReset();
    mockClassifySourcePublisher.mockImplementation(() => undefined); // pass through to the real classifier
  });

  it("ZERO-CHANGE CONTROL: flag OFF → the Review Context source payload is byte-identical to the pre-Order-4 payload, and the classifier is never invoked", async () => {
    expect(JSON.stringify(normalizeSourceUrls(RAW))).toBe(BASELINE_JSON); // the baseline is still what today's normalizer yields
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: receipt(RAW) }) });
    const result = await call(REVIEWER_UID, "reviewer", true);
    if (result.status !== "ok") throw new Error("expected ok");
    expect(JSON.stringify(result.context.decisionReceipt.sources)).toBe(BASELINE_JSON);
    for (const s of result.context.decisionReceipt.sources) expect(Object.keys(s)).toEqual(["url", "hostname"]);
    expect(JSON.stringify(result.context)).not.toContain("publisher");
    expect(mockClassifySourcePublisher).not.toHaveBeenCalled();
  });

  it("flag ON → the same links (URL, hostname, order, dedup) each carry ONE publisher classification of their first-seen raw source", async () => {
    mockPublisherClassEnabled = true;
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: receipt(RAW) }) });
    const result = await call(REVIEWER_UID, "reviewer", true);
    if (result.status !== "ok") throw new Error("expected ok");
    const sources = result.context.decisionReceipt.sources;
    // Links are unchanged.
    expect(JSON.stringify(sources.map(({ url, hostname }) => ({ url, hostname })))).toBe(BASELINE_JSON);
    expect(sources.map((s) => [s.hostname, s.publisher?.publisherClass, s.publisher?.reasonCode])).toEqual([
      ["www.sec.gov", "GOVERNMENT", "matched_restricted_namespace"],
      ["en.wikipedia.org", "OPEN_CONTRIBUTION_PLATFORM", "matched_registry_entry"],
      ["www.cdc.gov", "UNCLASSIFIED", "credential_bearing_url"], // MUTATION I: displayed as before, but never classified
      ["localhost", "UNCLASSIFIED", "non_public_host"], // MUTATION L
      ["www.reuters.com", "UNCLASSIFIED", "no_rule_matched"],
    ]);
    expect(sources[0].publisher).toEqual({ publisherClass: "GOVERNMENT", reasonCode: "matched_restricted_namespace", matchedRule: { kind: "namespace", value: "gov" }, host: "www.sec.gov", classifierVersion: 1 });
    // MUTATION F: the URL cited twice (once with whitespace) is ONE link with ONE classification — classified once.
    expect(sources.filter((s) => s.url === "https://www.sec.gov/cgi-bin/browse-edgar")).toHaveLength(1);
    // Exact raw-string comparison: the URL appears twice in RAW (once whitespace-padded); only the first is classified.
    expect(mockClassifySourcePublisher.mock.calls.filter(([raw]) => String(raw).trim() === "https://www.sec.gov/cgi-bin/browse-edgar")).toHaveLength(1);
    expect(mockClassifySourcePublisher.mock.calls.map(([raw]) => raw)).toContain("https://www.sec.gov/cgi-bin/browse-edgar");
    // MUTATION C: labels are neither displayed nor classified nor sent.
    expect(mockClassifySourcePublisher.mock.calls.map(([raw]) => raw)).not.toContain("official government report");
    expect(JSON.stringify(result.context)).not.toContain("official government report");
    expect(JSON.stringify(result.context)).not.toContain("NIST glossary");
  });

  it("flag ON leaves every other Decision Receipt field — including sourceBacked — untouched (MUTATION H)", async () => {
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: { ...receipt(RAW), sourceBacked: false } }) });
    const off = await call(REVIEWER_UID, "reviewer", true);
    mockPublisherClassEnabled = true;
    const on = await call(REVIEWER_UID, "reviewer", true);
    if (off.status !== "ok" || on.status !== "ok") throw new Error("expected ok");
    const strip = (ctx: typeof on.context) => JSON.parse(JSON.stringify({ ...ctx, decisionReceipt: { ...ctx.decisionReceipt, sources: ctx.decisionReceipt.sources.map(({ url, hostname }) => ({ url, hostname })) } }));
    expect(strip(on.context)).toEqual(strip(off.context));
    expect(on.context.decisionReceipt.sourceBacked).toBe(false);
  });

  it("decisionReceiptSourceLinks: flag off returns exactly normalizeSourceUrls (same objects' shape); empty input stays empty either way", () => {
    expect(decisionReceiptSourceLinks(RAW, false)).toEqual(normalizeSourceUrls(RAW));
    expect(decisionReceiptSourceLinks([], true)).toEqual([]);
    expect(decisionReceiptSourceLinks(["NIST glossary"], true)).toEqual([]);
    expect(mockClassifySourcePublisher).not.toHaveBeenCalled();
  });
});

describe("Order 4 — B4: the server never reorders sources by publisher class", () => {
  beforeEach(() => {
    mockClassifySourcePublisher.mockReset();
    mockClassifySourcePublisher.mockImplementation(() => undefined);
  });
  it("flag ON keeps exactly the normalizeSourceUrls order for a deliberately unranked input", () => {
    const UNRANKED = ["https://en.wikipedia.org/wiki/X", "https://www.reuters.com/y", "https://www.sec.gov/x", "https://who.int/news"];
    const links = decisionReceiptSourceLinks(UNRANKED, true);
    expect(links.map((l) => l.url)).toEqual(normalizeSourceUrls(UNRANKED).map((l) => l.url));
    expect(links.map((l) => l.publisher?.publisherClass)).toEqual(["OPEN_CONTRIBUTION_PLATFORM", "UNCLASSIFIED", "GOVERNMENT", "INTERGOVERNMENTAL_ORGANIZATION"]);
  });
});

describe("Order 4 — E6: reviewContext never re-exports the raw classifier", () => {
  const realClassifier = jest.requireActual("@/lib/sourceAuthority/classifySourcePublisher").classifySourcePublisher;
  const realModule = jest.requireActual("@/lib/sourceAuthority/classifySourcePublisher") as Record<string, unknown>;
  const realHost = jest.requireActual("@/lib/sourceAuthority/normalizeAuthorityHost") as Record<string, unknown>;

  it("no public export of reviewContext IS the classifier (or another sourceAuthority function), under any name", () => {
    const forbidden = new Set<unknown>([classifierAsSeenByReviewContext, realClassifier, ...Object.values(realModule), ...Object.values(realHost)].filter((v) => typeof v === "function"));
    const leaks = Object.entries(reviewContextModule).filter(([, v]) => forbidden.has(v)).map(([k]) => k);
    expect(leaks).toEqual([]);
    // Non-vacuity: the intended helper IS exported, and it is not the classifier.
    expect(typeof reviewContextModule.decisionReceiptSourceLinks).toBe("function");
    expect(forbidden.has(reviewContextModule.decisionReceiptSourceLinks)).toBe(false);
  });

  it("no approved read-path module contains value re-export syntax for sourceAuthority symbols", () => {
    const root = join(__dirname, "..", "..", "..");
    for (const rel of ["lib/workspaces/reviewContext.ts", "lib/client/workspaceReviewClient.ts", "components/workspace/DecisionReceiptSection.tsx"]) {
      const code = readFileSync(join(root, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect({ rel, starReexport: /export\s*\*\s*(?:as\s+\w+\s*)?from\s*["'][^"']*sourceAuthority/.test(code) }).toEqual({ rel, starReexport: false });
      expect({ rel, namedReexportFrom: /export\s*\{[^}]*\}\s*from\s*["'][^"']*sourceAuthority/.test(code) && !/export\s+type\s*\{[^}]*\}\s*from\s*["'][^"']*sourceAuthority/.test(code) }).toEqual({ rel, namedReexportFrom: false });
      expect({ rel, localReexport: /export\s*\{[^}]*\b(classifySourcePublisher|registryEntryMatches|normalizeAuthorityHost|labelBoundaryMatch|REGISTRY_ENTRIES|RESTRICTED_NAMESPACE_RULES)\b[^}]*\}/.test(code) }).toEqual({ rel, localReexport: false });
    }
  });
});

describe("Order 4 Slice 2a — Workspace Source Standing on the Decision Receipt sources", () => {
  // Same fixture as the publisher block: labels, a duplicate, a credential-bearing URL, localhost, a non-http scheme.
  const RAW = [
    "NIST glossary",
    "https://www.sec.gov/cgi-bin/browse-edgar",
    "https://en.wikipedia.org/wiki/Inflation",
    "  https://www.sec.gov/cgi-bin/browse-edgar  ",
    "https://user:pw@www.cdc.gov/x",
    "http://localhost/admin",
    "javascript:alert(1)",
    "https://www.reuters.com/world/x#section-2",
  ];
  const receipt = (sources: string[]) => ({ conclusion: "Overall risk is moderate.", basis: [], assumptions: [], uncertainties: [], limitations: [], sources, sourceBacked: true, humanReviewNeeded: true });
  const { sourceIdentityV1 } = jest.requireActual("@/lib/sourceStanding/sourceIdentity");
  const AS_OF = Timestamp.fromMillis(Date.UTC(2026, 9, 1));
  function seedStanding(url: string, fields: Record<string, unknown>, workspaceId: string = WS_ID) {
    const identity = sourceIdentityV1(url);
    stores.sourceAuthority.set(`${workspaceId}::${identity.idHash}`, { schemaVersion: 1, workspaceId, identity, revision: 1, updatedAt: AS_OF, updatedByUid: ADMIN_UID, ...fields });
    return identity;
  }
  const standingReads = () => mockGetAllCalls.flat().filter((p) => p.startsWith("sourceAuthority/"));

  beforeEach(() => {
    mockPublisherClassEnabled = false;
    mockSourceAuthorityMetadataEnabled = false;
    mockGetAllCalls.length = 0;
    mockClassifySourcePublisher.mockReset();
    mockClassifySourcePublisher.mockImplementation(() => undefined);
  });

  it("ZERO-CHANGE CONTROL: flag OFF → zero Source Standing reads, no `standing` key, payload byte-identical to the links-only payload — even with standing recorded", async () => {
    seedStanding("https://www.sec.gov/cgi-bin/browse-edgar", { status: "ACCEPTED", reasonCode: "primary_document" });
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: receipt(RAW) }) });
    const result = await call(REVIEWER_UID, "reviewer", true);
    if (result.status !== "ok") throw new Error("expected ok");
    expect(JSON.stringify(result.context.decisionReceipt.sources)).toBe(JSON.stringify(normalizeSourceUrls(RAW)));
    expect(JSON.stringify(result.context)).not.toContain("standing");
    expect(standingReads()).toEqual([]);
  });

  it("flag OFF: the whole context is byte-identical with and without recorded standing (no other field moves)", async () => {
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: receipt(RAW) }) });
    const before = await call(REVIEWER_UID, "reviewer", true);
    seedStanding("https://www.sec.gov/cgi-bin/browse-edgar", { status: "DISPUTED", reasonCode: "inaccurate_or_unreliable_for_workspace" });
    const after = await call(REVIEWER_UID, "reviewer", true);
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
  });

  it("flag ON → same links (URL, hostname, order, dedup, count); recorded standing attached per exact document; absence adds no key", async () => {
    mockSourceAuthorityMetadataEnabled = true;
    seedStanding("https://www.sec.gov/cgi-bin/browse-edgar", { status: "ACCEPTED", reasonCode: "primary_document" });
    seedStanding("https://www.reuters.com/world/x", { status: "DISPUTED", reasonCode: "inaccurate_or_unreliable_for_workspace" }); // fragment-free identity matches the #section-2 citation
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: receipt(RAW) }) });
    const result = await call(REVIEWER_UID, "reviewer", true);
    if (result.status !== "ok") throw new Error("expected ok");
    const sources = result.context.decisionReceipt.sources;
    expect(JSON.stringify(sources.map(({ url, hostname }) => ({ url, hostname })))).toBe(JSON.stringify(normalizeSourceUrls(RAW)));
    expect(sources.map((s) => s.standing ?? null)).toEqual([
      { status: "ACCEPTED", asOf: "2026-10-01T00:00:00.000Z" },
      null, // wikipedia: nothing recorded → no key, never "accepted"
      null, // userinfo-bearing URL: displayed (known debt) but has no identity, never looked up
      null, // localhost: no identity
      { status: "DISPUTED", asOf: "2026-10-01T00:00:00.000Z" },
    ]);
    expect(Object.keys(sources[1])).toEqual(["url", "hostname"]);
    // Exact-document reads only: wikipedia, sec, reuters — never the userinfo/localhost links.
    expect(standingReads().length).toBe(3);
    expect(standingReads().every((p) => p.startsWith(`sourceAuthority/${WS_ID}::`))).toBe(true);
  });

  it("flag ON: another Workspace's standing for the same document is never used", async () => {
    mockSourceAuthorityMetadataEnabled = true;
    seedStanding("https://www.sec.gov/cgi-bin/browse-edgar", { status: "ACCEPTED", reasonCode: "primary_document" }, OTHER_WS_ID);
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: receipt(RAW) }) });
    const result = await call(REVIEWER_UID, "reviewer", true);
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.context.decisionReceipt.sources.some((s) => s.standing)).toBe(false);
  });

  it("flag ON: a malformed record is UNRESOLVED with no date, actor, reason or revision", async () => {
    mockSourceAuthorityMetadataEnabled = true;
    seedStanding("https://www.sec.gov/cgi-bin/browse-edgar", { status: "ACCEPTED", reasonCode: "replaced_by_successor" });
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: receipt(RAW) }) });
    const result = await call(REVIEWER_UID, "reviewer", true);
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.context.decisionReceipt.sources[0].standing).toEqual({ status: "UNRESOLVED" });
    const json = JSON.stringify(result.context);
    for (const leaked of ["primary_document", "replaced_by_successor", "updatedByUid", ADMIN_UID, "revision"]) expect(json).not.toContain(leaked);
  });

  it("flag ON: SUPERSEDED carries the successor's canonical URL; the link list itself never grows", async () => {
    mockSourceAuthorityMetadataEnabled = true;
    const next = seedStanding("https://www.sec.gov/new-edgar", { status: "ACCEPTED", reasonCode: "designated_reference" });
    seedStanding("https://www.sec.gov/cgi-bin/browse-edgar", { status: "SUPERSEDED", reasonCode: "replaced_by_successor", successorIdHash: next.idHash });
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: receipt(RAW) }) });
    const result = await call(REVIEWER_UID, "reviewer", true);
    if (result.status !== "ok") throw new Error("expected ok");
    expect(result.context.decisionReceipt.sources[0].standing).toEqual({ status: "SUPERSEDED", asOf: "2026-10-01T00:00:00.000Z", successorUrl: "https://www.sec.gov/new-edgar" });
    expect(result.context.decisionReceipt.sources).toHaveLength(normalizeSourceUrls(RAW).length);
  });

  it("flag ON leaves every other field — sourceBacked, publisher, review, viewer — untouched", async () => {
    mockPublisherClassEnabled = true;
    seedStanding("https://www.sec.gov/cgi-bin/browse-edgar", { status: "DISPUTED", reasonCode: "inaccurate_or_unreliable_for_workspace" });
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: { ...receipt(RAW), sourceBacked: false } }) });
    const off = await call(REVIEWER_UID, "reviewer", true);
    mockSourceAuthorityMetadataEnabled = true;
    const on = await call(REVIEWER_UID, "reviewer", true);
    if (off.status !== "ok" || on.status !== "ok") throw new Error("expected ok");
    const strip = (ctx: typeof on.context) => JSON.parse(JSON.stringify({ ...ctx, decisionReceipt: { ...ctx.decisionReceipt, sources: ctx.decisionReceipt.sources.map(({ standing: _s, ...rest }) => rest) } }));
    expect(strip(on.context)).toEqual(strip(off.context));
    expect(on.context.decisionReceipt.sourceBacked).toBe(false);
    // Publisher class never implies standing: a GOVERNMENT-classified link is DISPUTED because a human said so, and the classes are independent.
    expect(on.context.decisionReceipt.sources[0].publisher?.publisherClass).toBe("GOVERNMENT");
    expect(on.context.decisionReceipt.sources[0].standing?.status).toBe("DISPUTED");
  });
});

describe("Slice 2a.1 — Review Context standing DTO privacy (recursive)", () => {
  const { sourceIdentityV1 } = jest.requireActual("@/lib/sourceStanding/sourceIdentity");
  const AS_OF = Timestamp.fromMillis(Date.UTC(2026, 9, 1));
  const RAW = ["https://www.sec.gov/a", "https://www.sec.gov/b", "https://www.sec.gov/c", "https://www.sec.gov/d"];
  const allKeys = (v: unknown, out: string[] = []): string[] => {
    if (Array.isArray(v)) v.forEach((x) => allKeys(x, out));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) (out.push(k), allKeys(x, out));
    return out;
  };
  beforeEach(() => {
    mockPublisherClassEnabled = false;
    mockSourceAuthorityMetadataEnabled = true;
    mockClassifySourcePublisher.mockReset();
    mockClassifySourcePublisher.mockImplementation(() => undefined);
  });
  afterEach(() => {
    mockSourceAuthorityMetadataEnabled = false;
  });

  it("every standing object carries only status / asOf / successorUrl — never actor, reason, revision, identity or history", async () => {
    const put = (url: string, fields: Record<string, unknown>) => {
      const identity = sourceIdentityV1(url);
      stores.sourceAuthority.set(`${WS_ID}::${identity.idHash}`, { schemaVersion: 1, workspaceId: WS_ID, identity, revision: 7, updatedAt: AS_OF, updatedByUid: "secret-actor-uid", ...fields });
      return identity;
    };
    put("https://www.sec.gov/a", { status: "ACCEPTED", reasonCode: "primary_document" });
    put("https://www.sec.gov/b", { status: "DISPUTED", reasonCode: "inaccurate_or_unreliable_for_workspace" });
    const d = put("https://www.sec.gov/d", { status: "ACCEPTED", reasonCode: "designated_reference" });
    put("https://www.sec.gov/c", { status: "SUPERSEDED", reasonCode: "replaced_by_successor", successorIdHash: d.idHash });
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: { conclusion: "Overall risk is moderate.", basis: [], assumptions: [], uncertainties: [], limitations: [], sources: RAW, sourceBacked: true, humanReviewNeeded: true } }) });
    const result = await call(REVIEWER_UID, "reviewer", true);
    if (result.status !== "ok") throw new Error("expected ok");
    const standings = result.context.decisionReceipt.sources.map((s) => s.standing).filter(Boolean);
    expect(standings).toHaveLength(4);
    for (const s of standings) expect(Object.keys(s as object).every((k) => ["status", "asOf", "successorUrl"].includes(k))).toBe(true);
    const keys = allKeys(result.context.decisionReceipt.sources);
    for (const k of ["actorUid", "actorRole", "updatedByUid", "reasonCode", "revision", "identity", "idHash", "events", "history", "successorIdHash"]) expect({ k, present: keys.includes(k) }).toEqual({ k, present: false });
    const json = JSON.stringify(result.context);
    for (const leak of ["secret-actor-uid", d.idHash, "primary_document", "designated_reference"]) expect(json).not.toContain(leak);
  });
});

describe("Slice 2a.1 — standing never moves review/governance semantics on the real Review Context path", () => {
  const { sourceIdentityV1 } = jest.requireActual("@/lib/sourceStanding/sourceIdentity");
  const RAW = ["https://www.sec.gov/a", "https://en.wikipedia.org/wiki/X"];
  const seedAll = (status: "ACCEPTED" | "DISPUTED") => {
    for (const url of RAW) {
      const identity = sourceIdentityV1(url);
      stores.sourceAuthority.set(`${WS_ID}::${identity.idHash}`, { schemaVersion: 1, workspaceId: WS_ID, identity, status, reasonCode: status === "ACCEPTED" ? "primary_document" : "inaccurate_or_unreliable_for_workspace", revision: 1, updatedAt: Timestamp.fromMillis(0), updatedByUid: "a" });
    }
  };
  const stripStanding = (ctx: any) => JSON.parse(JSON.stringify({ ...ctx, decisionReceipt: { ...ctx.decisionReceipt, sources: ctx.decisionReceipt.sources.map(({ standing: _s, ...rest }: any) => rest) } }));
  afterEach(() => {
    mockSourceAuthorityMetadataEnabled = false;
  });

  it("flag ON: none / all ACCEPTED / all DISPUTED → identical sourceBacked, reviewOverview, review, assignment, panel and viewer flags", async () => {
    mockSourceAuthorityMetadataEnabled = true;
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: { conclusion: "Overall risk is moderate.", basis: [], assumptions: [], uncertainties: [], limitations: [], sources: RAW, sourceBacked: true, humanReviewNeeded: true } }) });
    const none = await call(OWNER_UID, "owner", true);
    seedAll("ACCEPTED");
    const acc = await call(OWNER_UID, "owner", true);
    seedAll("DISPUTED");
    const dis = await call(OWNER_UID, "owner", true);
    if (none.status !== "ok" || acc.status !== "ok" || dis.status !== "ok") throw new Error("expected ok");
    expect(acc.context.decisionReceipt.sources.map((s) => s.standing?.status)).toEqual(["ACCEPTED", "ACCEPTED"]); // non-vacuous: standing really attached
    expect(dis.context.decisionReceipt.sources.map((s) => s.standing?.status)).toEqual(["DISPUTED", "DISPUTED"]);
    expect(stripStanding(acc.context)).toEqual(stripStanding(none.context));
    expect(stripStanding(dis.context)).toEqual(stripStanding(none.context));
  });
});

describe("Slice 2b — real getReviewContext output rendered by the real Decision Receipt component", () => {
  const { createElement } = jest.requireActual("react");
  const TestRenderer = jest.requireActual("react-test-renderer");
  const DRS = jest.requireActual("@/components/workspace/DecisionReceiptSection").default;
  const { sourceIdentityV1 } = jest.requireActual("@/lib/sourceStanding/sourceIdentity");
  const textOf = (n: any): string => (typeof n === "string" ? n : n.children.map(textOf).join(""));
  const URLS = ["https://www.sec.gov/a", "https://en.wikipedia.org/wiki/B", "https://www.reuters.com/c", "https://who.int/d", "https://example.org/e"];
  const put = (url: string, fields: Record<string, unknown>) => {
    const identity = sourceIdentityV1(url);
    stores.sourceAuthority.set(`${WS_ID}::${identity.idHash}`, fields.junk ? fields : { schemaVersion: 1, workspaceId: WS_ID, identity, revision: 2, updatedAt: Timestamp.fromMillis(Date.UTC(2026, 9, 1, 12)), updatedByUid: "uid-admin", ...fields });
    return identity;
  };
  afterEach(() => {
    mockSourceAuthorityMetadataEnabled = false;
  });

  async function renderFor(flag: boolean) {
    mockSourceAuthorityMetadataEnabled = flag;
    const result = await call(REVIEWER_UID, "reviewer", true);
    if (result.status !== "ok") throw new Error("expected ok");
    const { createCommitted } = jest.requireActual("@/lib/__tests__/reactTestRendererCommitted");
    const r = createCommitted(createElement(DRS, { receipt: result.context.decisionReceipt, reviewOverview: "" }));
    const rows = r.root.findAll((n: any) => n.type === "li" && n.findAll((c: any) => c.type === "a").length === 1).map((li: any) => li.children.filter((c: any) => typeof c !== "string").map(textOf));
    const hrefs = r.root.findAll((n: any) => n.type === "a").map((a: any) => a.props.href);
    return { r, rows, hrefs, json: JSON.stringify(r.toJSON()) };
  }

  it("flag ON: ACCEPTED / DISPUTED / SUPERSEDED / UNRESOLVED / absent render as specified; the successor is never a link", async () => {
    put(URLS[0], { status: "ACCEPTED", reasonCode: "primary_document" });
    put(URLS[1], { status: "DISPUTED", reasonCode: "inaccurate_or_unreliable_for_workspace" });
    const succ = put("https://www.sec.gov/successor", { status: "ACCEPTED", reasonCode: "designated_reference" });
    put(URLS[2], { status: "SUPERSEDED", reasonCode: "replaced_by_successor", successorIdHash: succ.idHash });
    put(URLS[3], { junk: true });
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: { conclusion: "Overall risk is moderate.", basis: [], assumptions: [], uncertainties: [], limitations: [], sources: URLS, sourceBacked: true, humanReviewNeeded: true } }) });
    const on = await renderFor(true);
    expect(on.rows).toEqual([
      ["www.sec.gov", "Accepted by this Workspace", "Workspace standing updated Oct 1, 2026"],
      ["en.wikipedia.org", "Disputed in this Workspace", "Workspace standing updated Oct 1, 2026"],
      ["www.reuters.com", "Superseded in this Workspace", "Workspace standing updated Oct 1, 2026"],
      ["who.int", "Workspace standing unavailable"],
      ["example.org"],
    ]);
    expect(on.hrefs).toEqual(URLS);
    for (const leak of ["successor", "uid-admin", "primary_document", "inaccurate_or_unreliable_for_workspace", "replaced_by_successor"]) expect(on.json).not.toContain(leak);
  });

  it("flag OFF: the identical seeded Workspace renders exactly the pre-Slice-2b receipt (no badge, date or standing disclaimer)", async () => {
    put(URLS[0], { status: "ACCEPTED", reasonCode: "primary_document" });
    put(URLS[1], { status: "DISPUTED", reasonCode: "inaccurate_or_unreliable_for_workspace" });
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: { conclusion: "Overall risk is moderate.", basis: [], assumptions: [], uncertainties: [], limitations: [], sources: URLS, sourceBacked: true, humanReviewNeeded: true } }) });
    const off = await renderFor(false);
    expect(off.rows).toEqual(URLS.map((u) => [new URL(u).hostname]));
    expect(off.json).not.toMatch(/Workspace standing|by this Workspace|in this Workspace/);
    expect(off.hrefs).toEqual(URLS);
  });
});

describe("Slice 2b-T2 — real getReviewContext: ACCEPTED / SUPERSEDED standing never changes decisionReceipt.sourceBacked", () => {
  const { sourceIdentityV1 } = jest.requireActual("@/lib/sourceStanding/sourceIdentity");
  const URL_A = "https://www.sec.gov/a";
  const URL_B = "https://en.wikipedia.org/wiki/B";
  const SUCC = "https://www.sec.gov/successor";
  const AT = Timestamp.fromMillis(Date.UTC(2026, 9, 1, 12));
  const put = (url: string, fields: Record<string, unknown>) => {
    const identity = sourceIdentityV1(url);
    stores.sourceAuthority.set(`${WS_ID}::${identity.idHash}`, { schemaVersion: 1, workspaceId: WS_ID, identity, revision: 1, updatedAt: AT, updatedByUid: "uid-admin", ...fields });
    return identity;
  };
  const receipt = (sourceBacked: boolean) => ({ conclusion: "Overall risk is moderate.", basis: ["b"], assumptions: [], uncertainties: [], limitations: [], sources: [URL_A, URL_B], sourceBacked, humanReviewNeeded: true });
  const stripStanding = (ctx: any) => JSON.parse(JSON.stringify({ ...ctx, decisionReceipt: { ...ctx.decisionReceipt, sources: ctx.decisionReceipt.sources.map(({ standing: _s, ...rest }: any) => rest) } }));
  async function ctxFor(flag: boolean) {
    mockSourceAuthorityMetadataEnabled = flag;
    const result = await call(REVIEWER_UID, "reviewer", true);
    if (result.status !== "ok") throw new Error("expected ok");
    return result.context;
  }
  afterEach(() => {
    mockSourceAuthorityMetadataEnabled = false;
  });

  it("ACCEPTED: sourceBacked=false stays false; only the optional standing differs from the no-standing context", async () => {
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: receipt(false) }) });
    const before = await ctxFor(true); // flag on, nothing recorded yet
    put(URL_A, { status: "ACCEPTED", reasonCode: "primary_document" });
    const after = await ctxFor(true);
    expect(after.decisionReceipt.sources[0].standing?.status).toBe("ACCEPTED"); // non-vacuous: standing really attached
    expect(before.decisionReceipt.sources[0].standing).toBeUndefined();
    expect(after.decisionReceipt.sourceBacked).toBe(false);
    expect(stripStanding(after)).toEqual(stripStanding(before));
    // and identical to the flag-off context once standing is removed
    expect(stripStanding(after)).toEqual(stripStanding(await ctxFor(false)));
  });

  it("SUPERSEDED (successor resolves): sourceBacked=true stays true; only the optional standing differs", async () => {
    seedRun({ governanceRecord: validGovernanceRecord({ decisionReceipt: receipt(true) }) });
    const before = await ctxFor(true);
    const succ = put(SUCC, { status: "ACCEPTED", reasonCode: "designated_reference" });
    put(URL_B, { status: "SUPERSEDED", reasonCode: "replaced_by_successor", successorIdHash: succ.idHash });
    const after = await ctxFor(true);
    const standing = after.decisionReceipt.sources[1].standing as { status: string; successorUrl?: string };
    expect(standing.status).toBe("SUPERSEDED"); // non-vacuous: not UNRESOLVED
    expect(standing.successorUrl).toBe(SUCC); // the successor really resolved
    expect(after.decisionReceipt.sourceBacked).toBe(true);
    expect(stripStanding(after)).toEqual(stripStanding(before));
    expect(stripStanding(after)).toEqual(stripStanding(await ctxFor(false)));
  });
});
