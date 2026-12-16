/**
 * The REAL review route (POST /api/governance/review) under real concurrency (Firestore emulator, real firebase-admin
 * transactions, real deletion barrier). Only authentication and governance visibility are stubbed.
 *
 * Invariants checked after every round:
 *   - a recorded decision is bound to exactly the content the reviewer was shown (recorded digest == shown digest), and
 *     that content is still the stored content (binding "current");
 *   - when the content changed after it was shown, the decision is refused (409) and nothing is recorded;
 *   - a revision submitted after "changes requested" and a concurrent approval never both take effect.
 * Skipped unless FIRESTORE_EMULATOR_HOST is set:
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8187 GCLOUD_PROJECT=demo-rdi npx jest --runTestsByPath <file>
 */
const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST;

jest.mock("@/lib/firebase/admin", () => {
  const { initializeApp, getApps } = jest.requireActual("firebase-admin/app");
  const { getFirestore } = jest.requireActual("firebase-admin/firestore");
  const app = getApps().find((a: { name: string }) => a.name === "rdi-emulator-2") ?? initializeApp({ projectId: "demo-rdi" }, "rdi-emulator-2");
  const mockDb = getFirestore(app);
  return {
    get adminDb() {
      return mockDb;
    },
  };
});
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("@/lib/governance/authCheck", () => ({
  resolveGovernanceRequestUser: async () => ({ ok: true, uid: "reviewer-1", email: "reviewer@example.test" }),
}));
jest.mock("@/lib/governance/governanceVisibleUserIds", () => ({
  resolveGovernanceVisibleUserIds: async () => ({ ok: true, visibleUserIds: null, queueScope: "admin_global" }),
  runOwnerVisibleInGovernance: () => true,
  governanceQueuePlanForbiddenResponse: () => new Response(null, { status: 403 }),
}));
jest.mock("@/lib/workspaces/runWorkspaceIntegrity", () => ({ validateRunWorkspaceAssociation: async () => ({ classification: "legacy" }) }));

import { NextRequest } from "next/server";
import { adminDb } from "@/lib/firebase/admin";
import { POST } from "@/app/api/governance/review/route";
import { bindLegacyReviewFields, legacyReviewBinding, legacyReviewedContent } from "@/lib/governance/legacyReviewBinding";
import { mergeRunContentRespectingReview, storeSynthesisRespectingReview } from "@/lib/governance/storeSynthesisRespectingReview";

const db = adminDb as unknown as FirebaseFirestore.Firestore;
const ROUNDS = 15;
const d = EMULATOR ? describe : describe.skip;

async function read(id: string) {
  return ((await db.collection("runs").doc(id).get()).data() ?? {}) as Record<string, unknown>;
}
function decide(id: string, action: "approved" | "blocked", reviewedContent: unknown) {
  return POST(
    new NextRequest("http://localhost/api/governance/review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: id, collection: "runs", action, ...(action === "blocked" ? { comment: "reason" } : {}), reviewedContent }),
    })
  );
}
const settled = (v: unknown) => ({ userId: "owner-1", question: "q", status: "complete", synthesizedStructuredReport: { v }, governanceStatus: "needs_review" });

d("reviewer-shown content binding on the emulator (real review route)", () => {
  jest.setTimeout(180_000);
  beforeAll(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  it("content stored while the reviewer views it: the decision is either on the shown content or refused — never on unseen content", async () => {
    let refused = 0;
    let committed = 0;
    for (let i = 0; i < ROUNDS; i++) {
      const id = `v-${Date.now()}-${i}`;
      await db.collection("runs").doc(id).set(settled(1));
      const shown = legacyReviewedContent(await read(id))!; // what the queue showed
      const [res] = await Promise.all([
        decide(id, i % 2 ? "approved" : "blocked", shown),
        storeSynthesisRespectingReview(db, id, { synthesizedStructuredReport: { v: 2, round: i } }, { forced: false }),
      ]);
      const run = await read(id);
      if (res.status === 200) {
        committed++;
        expect(run.governanceReviewedContent).toEqual(shown);
        // The store either committed first (then the decision must have been refused — contradiction) or was held.
        expect(run.synthesizedStructuredReport).toEqual({ v: 1 });
        expect(legacyReviewBinding(run)).toBe("current");
      } else {
        refused++;
        expect(res.status).toBe(409);
        expect((await res.json()).error.code).toBe("content_changed");
        expect(run).not.toHaveProperty("governanceReviewedBy");
        expect(run.governanceStatus).toBe("needs_review");
      }
    }
    // Non-vacuity: report the interleavings actually exercised.
    // eslint-disable-next-line no-console
    process.stdout.write(`[emulator] shown-content race: committed=${committed} refused=${refused}\n`);
    expect(committed + refused).toBe(ROUNDS);
  });

  it("a stale reference is always refused, even with no concurrent writer", async () => {
    const id = `st-${Date.now()}`;
    await db.collection("runs").doc(id).set(settled(1));
    const stale = legacyReviewedContent(settled(0))!;
    const res = await decide(id, "approved", stale);
    expect(res.status).toBe(409);
    expect(await read(id)).not.toHaveProperty("governanceReviewedBy");
  });

  it("revision after changes requested vs a concurrent approval: never both", async () => {
    let approvals = 0;
    let revisions = 0;
    for (let i = 0; i < ROUNDS; i++) {
      const id = `rv-${Date.now()}-${i}`;
      const base = settled(1);
      await db.collection("runs").doc(id).set({ ...base, governanceReviewedBy: "reviewer-0", governanceReviewedAt: "2026-12-01T00:00:00.000Z", governanceReviewComment: "please fix", ...bindLegacyReviewFields(base) });
      const shown = legacyReviewedContent(await read(id))!;
      const [res, store] = await Promise.all([
        decide(id, "approved", shown),
        storeSynthesisRespectingReview(db, id, { synthesizedStructuredReport: { v: 2, round: i } }, { forced: false, revision: true }),
      ]);
      const run = await read(id);
      if (res.status === 200) {
        approvals++;
        expect(store.kind).toBe("held");
        expect(run.synthesizedStructuredReport).toEqual({ v: 1 });
        expect(run.governanceStatus).toBe("approved");
        expect(legacyReviewBinding(run)).toBe("current");
      } else {
        revisions++;
        expect(res.status).toBe(409);
        expect(store.kind).toBe("superseded");
        expect(run.synthesizedStructuredReport).toEqual({ v: 2, round: i });
        expect(run.governanceStatus).toBe("needs_review");
        expect(run).not.toHaveProperty("governanceReviewedBy");
        expect(run.governanceReviewSuperseded).toMatchObject({ pending: true, reason: "revision_submitted", priorReviewComment: "please fix" });
        expect(legacyReviewBinding(run)).toBe("content_changed");
      }
    }
    process.stdout.write(`[emulator] revision race: approvals=${approvals} revisions=${revisions}\n`);
    expect(approvals + revisions).toBe(ROUNDS);
  });

  it("execution writer adding content vs a decision: a recorded decision always covers the stored content", async () => {
    let decidedFirst = 0;
    let refused = 0;
    for (let i = 0; i < ROUNDS; i++) {
      const id = `x-${Date.now()}-${i}`;
      await db.collection("runs").doc(id).set(settled(1));
      const shown = legacyReviewedContent(await read(id))!;
      const [res] = await Promise.all([
        decide(id, i % 2 ? "approved" : "blocked", shown),
        mergeRunContentRespectingReview(db, id, { legacyAdaptiveOutput: { round: i } }),
      ]);
      const run = await read(id);
      expect(run.legacyAdaptiveOutput).toEqual({ round: i });
      // Invariant: a recorded reviewer always describes the stored content.
      if (typeof run.governanceReviewedBy === "string") expect(legacyReviewBinding(run)).toBe("current");
      if (res.status === 200) {
        decidedFirst++;
        // The decision landed first; the later content superseded it (a block stays blocked).
        expect(run).not.toHaveProperty("governanceReviewedBy");
        expect(run.governanceReviewSuperseded).toMatchObject({ pending: true, reason: "content_extended" });
        expect(run.governanceStatus).toBe(i % 2 ? "needs_review" : "blocked");
      } else {
        refused++;
        expect(res.status).toBe(409);
      }
    }
    process.stdout.write(`[emulator] execution-writer race: decidedFirst=${decidedFirst} refused=${refused}\n`);
    expect(decidedFirst + refused).toBe(ROUNDS);
  });
});
