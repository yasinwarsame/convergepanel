/**
 * The legacy Team decision route on the REAL Firestore emulator (real firebase-admin transaction semantics):
 * concurrent decisions on one record, and a newer research projection created while the decision transaction is
 * open. The emulator's locking is not Production's; these tests assert the invariant that must hold whichever way the
 * race resolves: one decision and one audit record per record state, and a decision on a superseded projection is
 * never read back as a current approval.
 * Skipped unless FIRESTORE_EMULATOR_HOST is set:
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8187 GCLOUD_PROJECT=demo-trd npx jest --runTestsByPath <file>
 */
const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST;
const PROJECT = "demo-trd";

// Hook run after the transaction's sibling-projection query has been read, before the transaction writes.
const raceHook: { afterSiblingQuery: null | (() => Promise<void>) } = { afterSiblingQuery: null };

jest.mock("@/lib/firebase/admin", () => {
  const { initializeApp, getApps } = jest.requireActual("firebase-admin/app");
  const { getFirestore, Query } = jest.requireActual("firebase-admin/firestore");
  const app = getApps().find((a: { name: string }) => a.name === "trd-emulator") ?? initializeApp({ projectId: "demo-trd" }, "trd-emulator");
  const real = getFirestore(app);
  const wrapped = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === "runTransaction") {
        return (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
          target.runTransaction(async (tx: any) => {
            const txProxy = new Proxy(tx, {
              get(t, p) {
                if (p === "get") {
                  return async (arg: unknown) => {
                    const res = await t.get(arg);
                    if (arg instanceof Query && raceHook.afterSiblingQuery) {
                      const h = raceHook.afterSiblingQuery;
                      raceHook.afterSiblingQuery = null; // first attempt only
                      await h();
                    }
                    return res;
                  };
                }
                const v = t[p];
                return typeof v === "function" ? v.bind(t) : v;
              },
            });
            return fn(txProxy);
          }, opts);
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return {
    get adminDb() {
      return wrapped;
    },
  };
});
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const roles: Record<string, string> = { "admin-a": "admin", "admin-b": "admin", "owner-uid": "admin" };
jest.mock("@/lib/teams/teamApiAuth", () => ({
  getRequestUid: async (req: Request) => req.headers.get("x-test-uid") ?? "admin-a",
  loadUserAndTeam: async () => ({ team: { id: "team1", members: [] } }),
  memberRole: (uid: string) => roles[uid] ?? null,
  isTeamAdmin: (role: string | null) => role === "owner" || role === "admin",
}));

import { NextRequest } from "next/server";
import { Timestamp } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase/admin";
import { POST } from "@/app/api/teams/runs/[runId]/decision/route";
import { readTeamRunDecisionBinding } from "@/lib/governance/teamRunDecisionIntegrity";
import { teamReviewDecisionVersionState } from "@/lib/governance/teamReviewDecisionVersion";

const maybe = EMULATOR ? describe : describe.skip;
const db = adminDb!;
const T0 = Date.parse("2026-07-27T00:00:00.000Z");

async function clear() {
  await fetch(`http://${EMULATOR}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: "DELETE" });
}
async function post(teamRunId: string, body: Record<string, unknown>, uid = "admin-a") {
  const res = await POST(
    new NextRequest(`http://localhost/api/teams/runs/${teamRunId}/decision`, { method: "POST", headers: { "x-test-uid": uid }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ runId: teamRunId }) } as never
  );
  return { status: res.status, json: (await res.json()) as any };
}
async function audits(teamRunId: string) {
  return (await db.collection("admin_audit_logs").where("teamRunId", "==", teamRunId).get()).docs.map((d) => d.data());
}
async function seedResearch() {
  await db.collection("runs").doc("run-1").set({ userId: "owner-uid", question: "q", synthesizedAt: Timestamp.fromMillis(T0 - 60_000) });
  await db.collection("teamRuns").doc("tr-old").set({ teamId: "team1", userId: "owner-uid", runId: "run-1", query: "q", timestamp: Timestamp.fromMillis(T0) });
}
/** The version state every reader derives for tr-old, computed from what is persisted now. */
async function persistedVersionStateOfOld() {
  const old = (await db.collection("teamRuns").doc("tr-old").get()).data()!;
  const sibs = (await db.collection("teamRuns").where("runId", "==", "run-1").get()).docs.filter((d) => d.id !== "tr-old");
  const run = (await db.collection("runs").doc("run-1").get()).data() ?? null;
  return teamReviewDecisionVersionState({
    runId: "run-1",
    verificationId: null,
    projectionCreatedAt: new Date(T0).toISOString(),
    run,
    newerProjectionExists: sibs.some((s) => s.data().teamId === "team1" && (s.data().timestamp as Timestamp).toMillis() > T0),
    decisionBinding: readTeamRunDecisionBinding("tr-old", old),
  });
}

maybe("legacy Team decision route on the Firestore emulator", () => {
  jest.setTimeout(60_000);
  beforeEach(async () => {
    await clear();
    raceHook.afterSiblingQuery = null;
  });
  afterAll(async () => {
    await clear();
  });

  it("two admins deciding the same record at once: exactly one decision and one audit record", async () => {
    await db.collection("verifications").doc("v-1").set({ userId: "owner-uid", claim: "c" });
    await db.collection("teamRuns").doc("tr-c").set({ teamId: "team1", userId: "owner-uid", runId: null, verificationId: "v-1", query: "c", timestamp: Timestamp.fromMillis(T0) });
    const [a, b] = await Promise.all([
      post("tr-c", { action: "approved", expectedDecidedAt: null }, "admin-a"),
      post("tr-c", { action: "rejected", expectedDecidedAt: null }, "admin-b"),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(["stale_decision_state", "decision_already_recorded"]).toContain(loser.json.error.code);
    const stored = (await db.collection("teamRuns").doc("tr-c").get()).data()!;
    const winner = a.status === 200 ? a : b;
    expect(stored.humanDecision.action).toBe(winner.json.humanDecision.action);
    const rows = await audits("tr-c");
    expect(rows).toHaveLength(1);
    expect(rows[0].decisionId).toBe(stored.humanDecision.integrity.decisionId);
  });

  it("a newer projection already committed when the decision is made: the route refuses it (record_superseded), nothing written", async () => {
    await seedResearch();
    await db.collection("teamRuns").doc("tr-new").set({ teamId: "team1", userId: "owner-uid", runId: "run-1", query: "q", timestamp: Timestamp.fromMillis(T0 + 3_600_000) });
    const r = await post("tr-old", { action: "approved", expectedDecidedAt: null }, "admin-b");
    expect([r.status, r.json.error.code]).toEqual([409, "record_superseded"]);
    expect((await db.collection("teamRuns").doc("tr-old").get()).data()!.humanDecision).toBeUndefined();
    expect(await audits("tr-old")).toHaveLength(0);
  });

  it("a newer projection of the run created while the decision transaction is open: never read back as a current approval", async () => {
    await seedResearch();
    let insertSettled = false;
    let insert: Promise<unknown> | null = null;
    raceHook.afterSiblingQuery = async () => {
      // another writer (non-transactional, as projection creation is) adds a newer projection of the same run
      insert = db
        .collection("teamRuns")
        .doc("tr-new")
        .set({ teamId: "team1", userId: "owner-uid", runId: "run-1", query: "q", timestamp: Timestamp.fromMillis(T0 + 3_600_000) })
        .then(() => (insertSettled = true));
      // give it time to land if the store lets it; a store that locks the query range keeps it waiting
      await Promise.race([insert, new Promise((r) => setTimeout(r, 1500))]);
    };
    const r = await post("tr-old", { action: "approved", expectedDecidedAt: null }, "admin-b");
    const settledDuringTx = insertSettled;
    await insert;
    expect((await db.collection("teamRuns").doc("tr-new").get()).exists).toBe(true);

    const stored = (await db.collection("teamRuns").doc("tr-old").get()).data()!;
    const rows = await audits("tr-old");
    if (r.status === 200) {
      // the decision committed on the older projection: one audit record, and every reader sees it superseded
      expect(rows).toHaveLength(1);
      expect(await persistedVersionStateOfOld()).toBe("superseded");
    } else {
      // the transaction saw the newer projection on retry and refused: nothing written
      expect([r.status, r.json.error.code]).toEqual([409, "record_superseded"]);
      expect(stored.humanDecision).toBeUndefined();
      expect(rows).toHaveLength(0);
    }
    // record how the emulator resolved the race (evidence only; Production locking may differ)
    // eslint-disable-next-line no-console
    console.log(`EMULATOR_RACE_OUTCOME status=${r.status} insertSettledDuringTx=${settledDuringTx}`);
  });
});
