/**
 * Review decisions under real concurrency (Firestore emulator, real firebase-admin transactions).
 * Races a synthesis store, a forced store and an automated evaluation against a human decision, many rounds each, and
 * checks after every round:
 *   - a recorded human decision always covers the current content (binding "current");
 *   - an automated evaluation never replaces a recorded human decision;
 *   - a superseded decision is never presented as current (reviewer fields cleared, back to review);
 *   - a policy result changes status only if the revision it evaluated is still current when it commits.
 * Skipped unless FIRESTORE_EMULATOR_HOST is set:
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8187 GCLOUD_PROJECT=demo-rdi npx jest --runTestsByPath <file>
 */
const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST;

jest.mock("@/lib/firebase/admin", () => {
  const { initializeApp, getApps } = jest.requireActual("firebase-admin/app");
  const { getFirestore } = jest.requireActual("firebase-admin/firestore");
  const app = getApps().find((a: { name: string }) => a.name === "rdi-emulator") ?? initializeApp({ projectId: "demo-rdi" }, "rdi-emulator");
  const mockDb = getFirestore(app);
  return {
    get adminDb() {
      return mockDb;
    },
  };
});
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock("@/lib/admin/entitlements", () => ({ getEffectiveEntitlements: async () => ({ planId: "pro" }) }));
jest.mock("@/lib/governance/governancePolicyStore", () => ({ loadGovernancePolicy: async () => ({ policyVersion: 7 }) }));
jest.mock("@/lib/governance/evaluateGovernance", () => ({
  evaluateGovernance: () => ({ status: "approved", reasons: ["r"], meta: { scoreFamily: "f", scoreThresholdsInEffect: {} } }),
}));

import { adminDb } from "@/lib/firebase/admin";
import { evaluateAndStoreGovernance } from "@/lib/governance/evaluateAndStore";
import { bindLegacyReviewFields, legacyDecisionProvenance, legacyPolicyReasonsBinding, legacyReviewBinding, legacyReviewedContent } from "@/lib/governance/legacyReviewBinding";
import { storeSynthesisRespectingReview } from "@/lib/governance/storeSynthesisRespectingReview";

const db = adminDb as unknown as FirebaseFirestore.Firestore;
const ROUNDS = 15;
const d = EMULATOR ? describe : describe.skip;

/** The legacy review route's transaction, reduced to its write semantics (compare-and-set on status + binding). */
async function humanDecision(runId: string, expectStatus: string, decision: "approved" | "blocked") {
  const ref = db.collection("runs").doc(runId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const cur = (snap.data() ?? {}) as Record<string, unknown>;
    const status = typeof cur.governanceStatus === "string" ? cur.governanceStatus : "needs_review";
    if (status !== expectStatus) return "conflict";
    tx.set(ref, { governanceStatus: decision, governanceReviewedBy: "reviewer-1", governanceReviewedAt: new Date().toISOString(), governanceReviewComment: "c", ...bindLegacyReviewFields(cur) }, { merge: true });
    return "committed";
  });
}
async function read(runId: string) {
  return ((await db.collection("runs").doc(runId).get()).data() ?? {}) as Record<string, unknown>;
}
function assertInvariant(run: Record<string, unknown>) {
  if (typeof run.governanceReviewedBy === "string") {
    expect(legacyReviewBinding(run)).toBe("current");
  }
}

d("review decision integrity on the emulator", () => {
  jest.setTimeout(120_000);
  beforeAll(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  const EVAL_INPUT = { consensusScore: 80, evidenceQuality: "strong", question: "q", runType: "research" } as never;
  const evalEvents = async (id: string) => (await db.collection("runs").doc(id).collection("governanceEvents").get()).docs.map((x) => x.data());

  it("evaluation vs concurrent content write — the result applies only if it committed before the new content (serializable check)", async () => {
    let applied = 0;
    let rejected = 0;
    for (let i = 0; i < ROUNDS; i++) {
      const id = `mb-${Date.now()}-${i}`;
      const ref = db.collection("runs").doc(id);
      await ref.set({ userId: "owner", question: "q", status: "complete", synthesizedStructuredReport: { executiveSummary: "v1" }, governanceStatus: "needs_review", governanceReasons: ["v1 pending"] });
      const evaluated = legacyReviewedContent(await read(id));
      // The content writer is a transaction that records whether the evaluation had already committed when it read.
      let writerSawEvaluation: boolean | null = null;
      await Promise.all([
        evaluateAndStoreGovernance({ runId: id, collection: "runs", input: EVAL_INPUT, ownerUid: "owner", evaluatedContent: evaluated }),
        db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          writerSawEvaluation = Boolean((snap.data() ?? {}).governanceMeta);
          tx.set(ref, { synthesizedStructuredReport: { executiveSummary: `v2-${i}` } }, { merge: true });
        }),
      ]);
      const run = await read(id);
      const ev = (await evalEvents(id)).filter((e) => e.action === "evaluated");
      expect(ev).toHaveLength(1);
      expect(ev[0].evaluatedContent).toEqual(evaluated);
      if (writerSawEvaluation) {
        // Evaluation serialized first, on v1: applied, bound to v1; readers now see its reasons as an earlier version's.
        expect(run.governanceStatus).toBe("approved");
        expect((run.governanceMeta as Record<string, unknown>).evaluatedContent).toEqual(evaluated);
        expect(legacyPolicyReasonsBinding(run)).toBe("earlier_version");
        expect(ev[0].revisionCheck).toBe("content_digest");
        applied++;
      } else {
        // New content serialized first: the v1 result never touches the v2 revision's status, reasons or meta.
        expect(run.governanceStatus).toBe("needs_review");
        expect(run.governanceReasons).toEqual(["v1 pending"]);
        expect(run.governanceMeta).toBeUndefined();
        expect(ev[0]).toMatchObject({ applied: false, notAppliedReason: "evaluated_content_superseded" });
        rejected++;
      }
    }
    expect(applied + rejected).toBe(ROUNDS);
    process.stderr.write(`stale-evaluation race split: applied-before-write=${applied} rejected-stale=${rejected}\n`);
  });

  it("deterministic stale evaluation — content changed after the caller's read: never applied, every round", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const id = `ms-${Date.now()}-${i}`;
      const ref = db.collection("runs").doc(id);
      await ref.set({ userId: "owner", question: "q", status: "complete", synthesizedStructuredReport: { executiveSummary: "v1" } });
      const evaluated = legacyReviewedContent(await read(id));
      await ref.set({ synthesizedStructuredReport: { executiveSummary: `v2-${i}` } }, { merge: true });
      const res = await evaluateAndStoreGovernance({ runId: id, collection: "runs", input: EVAL_INPUT, ownerUid: "owner", evaluatedContent: evaluated });
      const run = await read(id);
      expect(run.governanceStatus).toBeUndefined();
      expect(run.governanceMeta).toBeUndefined();
      expect(res).toEqual({ governanceStatus: "needs_review" });
      const [ev] = await evalEvents(id);
      expect(ev).toMatchObject({ action: "evaluated", nextStatus: "approved", applied: false, notAppliedReason: "evaluated_content_superseded", evaluatedContent: evaluated });
      // Control: the same evaluation of the CURRENT revision applies.
      await evaluateAndStoreGovernance({ runId: id, collection: "runs", input: EVAL_INPUT, ownerUid: "owner", evaluatedContent: legacyReviewedContent(run) });
      expect((await read(id)).governanceStatus).toBe("approved");
    }
  });

  it("three-way race — evaluation of v1, a content write and a human block; the block is never lowered and no stale result applies", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const id = `m3-${Date.now()}-${i}`;
      const ref = db.collection("runs").doc(id);
      await ref.set({ userId: "owner", question: "q", status: "complete", synthesizedStructuredReport: { executiveSummary: "v1" }, governanceStatus: "needs_review" });
      const evaluated = legacyReviewedContent(await read(id));
      let writerSawEvaluation = false;
      await Promise.all([
        evaluateAndStoreGovernance({ runId: id, collection: "runs", input: EVAL_INPUT, ownerUid: "owner", evaluatedContent: evaluated }),
        humanDecision(id, "needs_review", "blocked"),
        storeSynthesisRespectingReview(db, id, { synthesizedStructuredReport: { executiveSummary: `v2-${i}` } }, { forced: false }).then(async (o) => {
          if (o.kind !== "held") writerSawEvaluation = Boolean((await read(id)).governanceMeta);
        }),
      ]);
      const run = await read(id);
      assertInvariant(run);
      if (typeof run.governanceReviewedBy === "string") expect(run.governanceStatus).toBe("blocked");
      const ev = (await evalEvents(id)).find((e) => e.action === "evaluated")!;
      if (ev.applied === false) expect(["human_decision_held", "evaluated_content_superseded"]).toContain(ev.notAppliedReason);
      // An applied evaluation was of the content current at its commit: its digest is the one it evaluated (v1), and only
      // the v1 → v2 write can have followed it.
      if (ev.applied !== false) {
        expect(ev.revisionCheck).toBe("content_digest");
        expect(ev.evaluatedContent).toEqual(evaluated);
      }
      void writerSawEvaluation;
    }
  });

  it("unfingerprintable content falls back to Firestore's update time (real Timestamps)", async () => {
    const { GeoPoint } = jest.requireActual("firebase-admin/firestore");
    for (let i = 0; i < 5; i++) {
      const id = `mu-${Date.now()}-${i}`;
      const ref = db.collection("runs").doc(id);
      await ref.set({ userId: "owner", question: "q", status: "complete", synthesizedStructuredReport: { executiveSummary: "v1" }, where: new GeoPoint(1, 2) });
      const snap = await ref.get();
      expect(legacyReviewedContent(snap.data() as Record<string, unknown>)).toBeNull();
      // Unchanged since the read → applies, checked by update time.
      await evaluateAndStoreGovernance({ runId: id, collection: "runs", input: EVAL_INPUT, ownerUid: "owner", evaluatedContent: null, evaluatedUpdateTime: snap.updateTime });
      expect((await read(id)).governanceStatus).toBe("approved");
      expect((await evalEvents(id))[0].revisionCheck).toBe("update_time");
      // Written since the read → not applied.
      const id2 = `mu2-${Date.now()}-${i}`;
      const ref2 = db.collection("runs").doc(id2);
      await ref2.set({ userId: "owner", question: "q", status: "complete", synthesizedStructuredReport: { executiveSummary: "v1" }, where: new GeoPoint(1, 2) });
      const snap2 = await ref2.get();
      await ref2.set({ synthesizedStructuredReport: { executiveSummary: "v2" } }, { merge: true });
      await evaluateAndStoreGovernance({ runId: id2, collection: "runs", input: EVAL_INPUT, ownerUid: "owner", evaluatedContent: null, evaluatedUpdateTime: snap2.updateTime });
      expect((await read(id2)).governanceStatus).toBeUndefined();
      expect((await evalEvents(id2))[0]).toMatchObject({ applied: false, notAppliedReason: "evaluated_content_superseded" });
      // No revision reference at all → unverifiable, not applied.
      const id3 = `mu3-${Date.now()}-${i}`;
      await db.collection("runs").doc(id3).set({ userId: "owner", question: "q", where: new GeoPoint(1, 2) });
      await evaluateAndStoreGovernance({ runId: id3, collection: "runs", input: EVAL_INPUT, ownerUid: "owner" });
      expect((await read(id3)).governanceStatus).toBeUndefined();
      expect((await evalEvents(id3))[0]).toMatchObject({ applied: false, notAppliedReason: "evaluated_revision_unverifiable" });
    }
  });

  it("automated-supersession race: an automated approval is never readable as the status of content it did not evaluate (concurrent readers)", async () => {
    let snapshots = 0;
    let sawSuperseded = 0;
    let sawReapproved = 0;
    for (let i = 0; i < ROUNDS; i++) {
      const id = `m1r-${Date.now()}-${i}`;
      const ref = db.collection("runs").doc(id);
      await ref.set({ userId: "owner", question: "q", status: "complete", synthesizedStructuredReport: { executiveSummary: "v1" } });
      const v1 = legacyReviewedContent(await read(id));
      await evaluateAndStoreGovernance({ runId: id, collection: "runs", input: EVAL_INPUT, ownerUid: "owner", evaluatedContent: v1 });
      expect((await read(id)).governanceStatus).toBe("approved");
      let done = false;
      const check = (run: Record<string, unknown>) => {
        snapshots++;
        // The invariant, on EVERY committed state a reader can observe: an automated approval is the status only of the
        // exact content its evaluation read; otherwise the shared label never says "Approved by automated policy".
        if (run.governanceStatus === "approved" && typeof run.governanceReviewedBy !== "string") {
          const evaluated = (run.governanceMeta as Record<string, unknown> | undefined)?.evaluatedContent as { digest?: string } | undefined;
          expect(evaluated?.digest).toBe(legacyReviewedContent(run)?.digest);
          expect(legacyDecisionProvenance(run)).toEqual({ decidedBy: "policy", versionBinding: null });
        }
      };
      const reader = (async () => {
        while (!done) check(await read(id));
      })();
      const v2Fields = { synthesizedStructuredReport: { executiveSummary: `v2-${i}` } };
      await Promise.all([
        storeSynthesisRespectingReview(db, id, v2Fields, { forced: false }).then(async () => {
          // The production order: a fresh read after the store, then the evaluation of exactly that revision.
          const after = await ref.get();
          return evaluateAndStoreGovernance({ runId: id, collection: "runs", input: EVAL_INPUT, ownerUid: "owner", evaluatedContent: legacyReviewedContent(after.data() as Record<string, unknown>), evaluatedUpdateTime: after.updateTime });
        }),
        // A late evaluation of v1 racing everything.
        evaluateAndStoreGovernance({ runId: id, collection: "runs", input: EVAL_INPUT, ownerUid: "owner", evaluatedContent: v1 }),
      ]);
      done = true;
      await reader;
      const final = await read(id);
      check(final);
      if (((final.governanceMeta as Record<string, unknown> | undefined)?.automatedSuperseded as Record<string, unknown> | undefined)?.priorStatus === "approved") sawSuperseded++;
      if (final.governanceStatus === "approved") sawReapproved++;
      expect(final.synthesizedStructuredReport).toEqual(v2Fields.synthesizedStructuredReport);
    }
    process.stderr.write(`automated-supersession race: ${snapshots} reader snapshots checked; superseded ${sawSuperseded}/${ROUNDS}; re-approved by a v2 evaluation ${sawReapproved}/${ROUNDS}\n`);
    expect(sawSuperseded).toBe(ROUNDS);
    expect(snapshots).toBeGreaterThan(ROUNDS * 2);
  });

  it("synthesis store vs human decision: a recorded decision always covers the stored content", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const id = `s-${Date.now()}-${i}`;
      await db.collection("runs").doc(id).set({ userId: "o", question: "q", synthesizedStructuredReport: { v: 1 }, governanceStatus: "needs_review" });
      const [decision, store] = await Promise.all([
        humanDecision(id, "needs_review", i % 2 ? "approved" : "blocked"),
        storeSynthesisRespectingReview(db, id, { synthesizedStructuredReport: { v: 2, round: i } }, { forced: false }),
      ]);
      const run = await read(id);
      assertInvariant(run);
      if (decision === "committed") expect(["held", "written"]).toContain(store.kind);
      // Whichever committed first, the decision (if recorded) is bound to the content now stored.
      if (store.kind === "held") expect(run.synthesizedStructuredReport).toEqual({ v: 1 });
    }
  });

  it("automated evaluation vs human block: the block always survives", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const id = `e-${Date.now()}-${i}`;
      await db.collection("runs").doc(id).set({ userId: "o", question: "q", synthesizedStructuredReport: { v: 1 }, governanceStatus: "needs_review" });
      const [decision] = await Promise.all([
        humanDecision(id, "needs_review", "blocked"),
        evaluateAndStoreGovernance({ runId: id, collection: "runs", input: { consensusScore: 90, question: "q", runType: "research" } as never, ownerUid: "o", evaluatedContent: legacyReviewedContent({ userId: "o", question: "q", synthesizedStructuredReport: { v: 1 }, governanceStatus: "needs_review" }) }),
      ]);
      const run = await read(id);
      assertInvariant(run);
      if (typeof run.governanceReviewedBy === "string") expect(run.governanceStatus).toBe("blocked");
      // The decision may legitimately lose its compare-and-set if the evaluation committed first; it is then retried.
      if (decision === "conflict") {
        expect(await humanDecision(id, String(run.governanceStatus), "blocked")).toBe("committed");
        await evaluateAndStoreGovernance({ runId: id, collection: "runs", input: { consensusScore: 90, question: "q", runType: "research" } as never, ownerUid: "o", evaluatedContent: legacyReviewedContent(await read(id)) });
        expect((await read(id)).governanceStatus).toBe("blocked");
      }
    }
  });

  it("forced store vs human decision: either the decision covers the content, or it was superseded (never inherited)", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const id = `f-${Date.now()}-${i}`;
      await db.collection("runs").doc(id).set({ userId: "o", question: "q", synthesizedStructuredReport: { v: 1 }, governanceStatus: "needs_review" });
      await Promise.all([
        humanDecision(id, "needs_review", "approved"),
        storeSynthesisRespectingReview(db, id, { synthesizedStructuredReport: { v: 2, round: i } }, { forced: true }),
      ]);
      const run = await read(id);
      assertInvariant(run);
      if (typeof run.governanceReviewedBy !== "string" && (run.governanceReviewSuperseded as { pending?: boolean } | undefined)?.pending) {
        expect(run.governanceStatus).toBe("needs_review");
        expect(legacyReviewBinding(run)).toBe("content_changed");
      }
      // A following automated approval never approves superseded content.
      await evaluateAndStoreGovernance({ runId: id, collection: "runs", input: { consensusScore: 90, question: "q", runType: "research" } as never, ownerUid: "o", evaluatedContent: legacyReviewedContent(run) });
      const after = await read(id);
      if ((after.governanceReviewSuperseded as { pending?: boolean } | undefined)?.pending) expect(after.governanceStatus).toBe("needs_review");
    }
  });
});
