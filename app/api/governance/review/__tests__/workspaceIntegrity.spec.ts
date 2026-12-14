/**
 * Phase 4B security completion — POST /api/governance/review.
 * See app/api/governance/audit/__tests__/workspaceIntegrityDrilldown.spec.ts
 * for the shared rationale. This mutation route echoes truncated question
 * content into its audit event / response and previously had no Layer-A
 * gate for the `runs` collection case.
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
/** Research deletion integrity (2026-11-03): research-run audit rows and events are now created in guarded transactions. */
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
      set: jest.fn().mockImplementation(async (fields: Record<string, unknown>, opts?: { merge?: boolean }) => {
        const existing = opts?.merge ? runDocs.get(id) || {} : {};
        runDocs.set(id, { ...existing, ...fields });
      }),
      collection: (sub: string) => ({
        add: jest.fn().mockResolvedValue({ id: "event-id" }),
        doc: () => ({ create: async (data: unknown) => void createdDocs.push({ collection: `${name}/${id}/${sub}`, data }) }),
      }),
    }),
  }),
  // Buffered: writes apply only when the callback completes, as a committed transaction would.
  runTransaction: async (fn: (txn: unknown) => Promise<unknown>) => {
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
// Research deletion integrity (2026-11-03, review M-1): the deletion-tombstone collection every review transaction reads.
installDeletionTombstoneCollection(mockAdminDb);

const mockedGetWorkspace = jest.fn();
jest.mock("@/lib/firestore/workspaces", () => ({ getWorkspace: (...args: any[]) => mockedGetWorkspace(...args) }));
jest.mock("@/lib/env", () => ({ WORKSPACES_ENABLED: true }));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/governance/review/route";
import { legacyReviewedContent } from "@/lib/governance/legacyReviewBinding";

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

function buildRequest(runId: string, collection = "runs", action = "approved") {
  return new NextRequest("http://localhost/api/governance/review", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // A research decision names the report version the reviewer was shown (computed from the stored run).
    body: JSON.stringify({ runId, collection, action, ...(collection === "runs" ? { reviewedContent: legacyReviewedContent(runDocs.get(runId)) } : {}) }),
  });
}
/** A settled legacy report (the only kind that takes a legacy decision). */
const SETTLED = { status: "complete", synthesizedStructuredReport: { executiveSummary: "r" } };

beforeEach(() => {
  runDocs.clear();
  jest.clearAllMocks();
  mockedResolveGovernanceRequestUser.mockResolvedValue({ ok: true, uid: "reviewer-uid", email: "reviewer@test.com" });
  mockedResolveVisibleUserIds.mockResolvedValue({ ok: true, visibleUserIds: null });
  mockedGetWorkspace.mockImplementation(async () => ({ status: "not_found" }));
});

describe("POST /api/governance/review — Workspace integrity", () => {
  it("legacy run (workspaceId absent) -> proceeds, no Workspace lookup", async () => {
    runDocs.set("run-1", { userId: "owner-a", question: "q", governanceStatus: "needs_review", ...SETTLED });
    const res = await POST(buildRequest("run-1"));
    expect(res.status).toBe(200);
    expect(mockedGetWorkspace).not.toHaveBeenCalled();
  });

  it("valid bound run -> proceeds", async () => {
    mockedGetWorkspace.mockResolvedValue({ status: "found", workspace: validWorkspace("owner-b") });
    runDocs.set("run-2", { userId: "owner-b", workspaceId: "personal-owner-b", question: "q", governanceStatus: "needs_review", ...SETTLED });
    const res = await POST(buildRequest("run-2"));
    expect(res.status).toBe(200);
  });

  it("invalid bound run -> 404, denied, no mutation performed", async () => {
    runDocs.set("run-3", { userId: "owner-c", workspaceId: "personal-owner-c", question: "q", governanceStatus: "needs_review", ...SETTLED });
    const res = await POST(buildRequest("run-3"));
    expect(res.status).toBe(404);
    expect(runDocs.get("run-3")?.governanceStatus).toBe("needs_review"); // unchanged
  });

  it("verifications collection is unaffected (no Workspace lookup)", async () => {
    runDocs.set("ver-1", { userId: "owner-a", claim: "q", governanceStatus: "needs_review" });
    await POST(buildRequest("ver-1", "verifications"));
    expect(mockedGetWorkspace).not.toHaveBeenCalled();
  });
});
