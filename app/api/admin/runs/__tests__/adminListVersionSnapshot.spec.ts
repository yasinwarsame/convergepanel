/**
 * the admin runs list labels a research row's status and its version state from ONE snapshot (the full
 * read), never a list-projection status paired with a version state classified from a later read.
 */
const mockedRequireAdminApiAccess = jest.fn();
jest.mock("@/lib/admin/privilegedAccess", () => ({
  ...jest.requireActual("@/lib/admin/privilegedAccess"),
  requirePrivilegedAccess: (...args: any[]) => mockedRequireAdminApiAccess(...args),
}));
jest.mock("@/lib/firestore/workspaces", () => ({ getWorkspace: async () => ({ status: "not_found" }) }));
jest.mock("@/lib/env", () => ({ WORKSPACES_ENABLED: true }));
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

let listRows: Array<{ id: string; data: Record<string, unknown> }> = [];
const fullDocs = new Map<string, Record<string, unknown>>();
let failFullRead = false;
function query(rows: () => Array<{ id: string; data: Record<string, unknown> }>): any {
  return { orderBy: () => query(rows), limit: () => query(rows), select: () => query(rows), get: async () => ({ docs: rows().map((r) => ({ id: r.id, data: () => r.data })) }) };
}
const mockAdminDb: any = {
  collection: (name: string) => ({ ...query(() => (name === "runs" ? listRows : [])), doc: (id: string) => ({ __path: `${name}/${id}` }) }),
  getAll: async (...refs: any[]) => {
    if (refs.some((r) => typeof r?.__path === "string" && r.__path.startsWith("runs/")) && failFullRead) throw new Error("read failed");
    return refs.map((r) => {
      const d = typeof r?.__path === "string" ? fullDocs.get(r.__path) : undefined;
      return d ? { exists: true, data: () => d } : { exists: false, data: () => ({ email: "u@example.com" }) };
    });
  },
};
jest.mock("@/lib/firebase/admin", () => ({ adminDb: mockAdminDb }));

import { NextRequest } from "next/server";
import { GET } from "@/app/api/admin/runs/route";
import { legacyReviewedContent } from "@/lib/governance/legacyReviewBinding";

const base = { userId: "u1", userEmail: "u1@example.com", question: "q", status: "complete", createdAt: { toMillis: () => 1764000000000 }, synthesizedStructuredReport: { executiveSummary: "x" } };
async function rows(): Promise<Record<string, any>> {
  const res = await GET(new NextRequest("http://localhost/api/admin/runs?type=research"));
  const body = await res.json();
  return Object.fromEntries((body.runs ?? []).map((r: any) => [r.runId, r]));
}
beforeEach(() => {
  mockedRequireAdminApiAccess.mockResolvedValue({ ok: true, actor: { uid: "admin-uid", email: "admin@example.com", tier: "ADMIN_PORTAL" } });
  listRows = [];
  fullDocs.clear();
  failFullRead = false;
});

it("a block that landed after the list read is shown as blocked (status and version from the same full read)", async () => {
  listRows = [{ id: "r1", data: { ...base, governanceStatus: "approved" } }];
  const full: Record<string, unknown> = { ...base, governanceStatus: "blocked" };
  fullDocs.set("runs/r1", full);
  const r = (await rows()).r1;
  expect(r).toBeDefined();
  expect(r.governanceStatus).toBe("blocked");
});
it("a verified approval in the full read is verified; the list status alone never is", async () => {
  const full: Record<string, unknown> = { ...base, governanceStatus: "approved", governanceMeta: {} };
  (full.governanceMeta as Record<string, unknown>).evaluatedContent = legacyReviewedContent(full);
  listRows = [{ id: "r2", data: { ...base, governanceStatus: "approved" } }];
  fullDocs.set("runs/r2", full);
  expect((await rows()).r2.governanceVersionState).toBe("verified");
});
it("a failed full read leaves no version state (the label is then 'version not verified')", async () => {
  listRows = [{ id: "r3", data: { ...base, governanceStatus: "approved" } }];
  failFullRead = true;
  const r = (await rows()).r3;
  expect(r).toBeDefined();
  expect(r.governanceVersionState).toBeUndefined();
  const { adminGovernanceStatusText } = jest.requireActual("@/components/admin/AdminRunsTab");
  expect(adminGovernanceStatusText(r.governanceStatus, r.governanceVersionState)).toBe("approved · version not verified");
});
