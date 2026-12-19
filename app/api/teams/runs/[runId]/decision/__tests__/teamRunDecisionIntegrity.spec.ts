/**
 * Decision integrity on the legacy Team decision route (`POST /api/teams/runs/{teamRunId}/decision`):
 * server-side authority, separation of duties, no silent overwrite, version binding, fail-closed legacy records,
 * and an audit record committed atomically with every decision. Runs against a store that models transactions.
 */
import { FakeTransactionalFirestore } from "@/lib/workspaces/__tests__/helpers/fakeTransactionalFirestore";

const db = new FakeTransactionalFirestore();
jest.mock("@/lib/firebase/admin", () => ({
  get adminDb() {
    return db;
  },
}));
const roles: Record<string, string> = { "admin-a": "admin", "admin-b": "admin", "owner-uid": "admin", "member-uid": "member" };
jest.mock("@/lib/teams/teamApiAuth", () => ({
  getRequestUid: async (req: Request) => req.headers.get("x-test-uid") ?? "admin-a",
  loadUserAndTeam: async () => ({ team: { id: "team1", members: [] } }),
  memberRole: (uid: string) => roles[uid] ?? null,
  isTeamAdmin: (role: string | null) => role === "owner" || role === "admin",
}));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/teams/runs/[runId]/decision/route";
import { readTeamRunDecisionBinding, teamRunDecisionMadeByRecordOwner } from "@/lib/governance/teamRunDecisionIntegrity";
import { teamReviewDecisionVersionState } from "@/lib/governance/teamReviewDecisionVersion";

const ts = (iso: string) => ({ toMillis: () => Date.parse(iso) });
const T0 = "2026-07-27T00:00:00.000Z";

type Body = Record<string, unknown>;
async function post(teamRunId: string, body: Body, uid = "admin-a") {
  const res = await POST(
    new NextRequest(`http://localhost/api/teams/runs/${teamRunId}/decision`, { method: "POST", headers: { "x-test-uid": uid }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ runId: teamRunId }) } as never
  );
  return { status: res.status, json: (await res.json()) as any };
}
const approve = (expectedDecidedAt: string | null = null) => ({ action: "approved", notes: "SECRET notes", expectedDecidedAt });
const auditPaths = () => db.paths("admin_audit_logs/");

function seedClaim(id = "tr-claim", overrides: Body = {}) {
  db.seed("verifications/v-1", { userId: "owner-uid", claim: "c" });
  db.seed(`teamRuns/${id}`, { teamId: "team1", userId: "owner-uid", runId: null, verificationId: "v-1", query: "SECRET claim", timestamp: ts(T0), ...overrides });
}
function seedResearch(id = "tr-research", overrides: Body = {}, run: Body = {}) {
  db.seed("runs/run-1", { userId: "owner-uid", question: "SECRET question", synthesizedAt: ts("2026-07-26T23:59:00.000Z"), ...run });
  db.seed(`teamRuns/${id}`, { teamId: "team1", userId: "owner-uid", runId: "run-1", query: "SECRET question", timestamp: ts(T0), ...overrides });
}

beforeEach(() => {
  db.docs.clear();
  db.hooks = {};
  db.writeLog = [];
});

describe("authorization stays server-side and team-scoped", () => {
  it("a non-admin member cannot decide", async () => {
    seedClaim();
    expect((await post("tr-claim", approve(), "member-uid")).status).toBe(403);
    expect(db.writeLog).toEqual([]);
  });
  it("another team's record is refused, whatever the caller sends", async () => {
    seedClaim("tr-claim", { teamId: "team2" });
    const r = await post("tr-claim", approve());
    expect([r.status, r.json.error.code]).toEqual([403, "forbidden"]);
    expect(db.writeLog).toEqual([]);
  });
  it("a missing record is 404", async () => {
    expect((await post("nope", approve())).status).toBe(404);
  });
});

describe("a decision is recorded with its binding and its audit record, in one transaction", () => {
  it("claim approval by a non-owner admin", async () => {
    seedClaim();
    const r = await post("tr-claim", approve());
    expect(r.status).toBe(200);
    const stored = db.read("teamRuns/tr-claim")!;
    expect(stored.humanDecision).toEqual(
      expect.objectContaining({ action: "approved", decidedBy: "admin-a", notes: "SECRET notes", integrity: expect.objectContaining({ v: 1, projectionId: "tr-claim", teamId: "team1", ownerUid: "owner-uid", decidedByRecordOwner: false, verificationId: "v-1", runId: null, projectionCreatedAt: T0, previous: null }) })
    );
    expect(readTeamRunDecisionBinding("tr-claim", stored)).toEqual({ bound: true, runSynthesizedAtMs: null });
    // the decision and the audit record commit together, both from the transaction
    expect(db.writeLog.map((w) => [w.kind, w.path.split("/")[0], w.via])).toEqual([
      ["update", "teamRuns", "tx"],
      ["create", "admin_audit_logs", "tx"],
    ]);
    const audit = db.read(auditPaths()[0])!;
    expect(audit).toEqual(expect.objectContaining({ action: "team_run_decision_recorded", byUid: "admin-a", teamId: "team1", teamRunId: "tr-claim", prevAction: null, nextAction: "approved", decidedByRecordOwner: false, outcome: "success" }));
    expect(audit.decisionId).toBe((stored.humanDecision as any).integrity.decisionId);
    expect(JSON.stringify(audit)).not.toMatch(/SECRET/);
  });
  it("research approval binds the run's synthesis time read in the transaction", async () => {
    seedResearch();
    const r = await post("tr-research", approve());
    expect(r.status).toBe(200);
    expect(r.json.humanDecision.integrity).toEqual(expect.objectContaining({ runId: "run-1", verificationId: null, runSynthesizedAt: "2026-07-26T23:59:00.000Z" }));
    expect(readTeamRunDecisionBinding("tr-research", db.read("teamRuns/tr-research"))).toEqual({ bound: true, runSynthesizedAtMs: Date.parse("2026-07-26T23:59:00.000Z") });
  });
  it("if the audit record cannot be written, the decision is not written either", async () => {
    seedClaim();
    db.hooks.failWrite = (w) => {
      if (w.path.startsWith("admin_audit_logs/")) throw new Error("audit store down");
    };
    await expect(post("tr-claim", approve())).rejects.toThrow("audit store down");
    expect(db.read("teamRuns/tr-claim")!.humanDecision).toBeUndefined();
  });
});

describe("separation of duties", () => {
  it("the record's owner cannot approve it", async () => {
    seedClaim();
    const r = await post("tr-claim", approve(), "owner-uid");
    expect([r.status, r.json.error.code]).toEqual([403, "self_approval_forbidden"]);
    expect(db.writeLog).toEqual([]);
  });
  it("the owner may still reject or escalate (conservative outcomes)", async () => {
    seedClaim("a");
    seedClaim("b");
    expect((await post("a", { action: "rejected", expectedDecidedAt: null }, "owner-uid")).status).toBe(200);
    expect((await post("b", { action: "escalated", expectedDecidedAt: null }, "owner-uid")).status).toBe(200);
    // recorded as the owner's own decision, in the stored decision and in the immutable audit record
    for (const id of ["a", "b"]) {
      const stored = db.read(`teamRuns/${id}`)!;
      expect((stored.humanDecision as any).integrity.decidedByRecordOwner).toBe(true);
      expect(teamRunDecisionMadeByRecordOwner(stored)).toBe(true);
    }
    const audits = auditPaths().map((p) => db.read(p)!);
    expect(audits.map((a) => [a.nextAction, a.byUid, a.decidedByRecordOwner]).sort()).toEqual([
      ["escalated", "owner-uid", true],
      ["rejected", "owner-uid", true],
    ]);
  });
  it("a non-owner's decision is not marked as the owner's; a legacy decision by the owner is detected from its decider", async () => {
    seedClaim();
    await post("tr-claim", { action: "rejected", expectedDecidedAt: null });
    expect(teamRunDecisionMadeByRecordOwner(db.read("teamRuns/tr-claim"))).toBe(false);
    expect(teamRunDecisionMadeByRecordOwner({ userId: "u1", humanDecision: { action: "rejected", decidedBy: "u1" } })).toBe(true);
    expect(teamRunDecisionMadeByRecordOwner({ userId: "u1", humanDecision: { action: "rejected", decidedBy: "u2" } })).toBe(false);
    expect(teamRunDecisionMadeByRecordOwner({ humanDecision: { action: "rejected", decidedBy: "u1" } })).toBe(false);
    expect(teamRunDecisionMadeByRecordOwner({ userId: "u1" })).toBe(false);
  });
  it("a record whose owner is unknown cannot be approved (fail closed)", async () => {
    seedClaim("tr-claim", { userId: undefined });
    const r = await post("tr-claim", approve());
    expect([r.status, r.json.error.code]).toEqual([409, "record_owner_unknown"]);
  });
});

describe("no silent overwrite: stale and concurrent writes", () => {
  it("expectedDecidedAt is required", async () => {
    seedClaim();
    const r = await post("tr-claim", { action: "approved" });
    expect([r.status, r.json.error.code]).toEqual([400, "expected_decision_state_required"]);
    expect(db.writeLog).toEqual([]);
  });
  it("a final decision is never replaced", async () => {
    seedClaim();
    const first = await post("tr-claim", approve());
    const at = first.json.humanDecision.decidedAt;
    const second = await post("tr-claim", { action: "rejected", expectedDecidedAt: at }, "admin-b");
    expect([second.status, second.json.error.code]).toEqual([409, "decision_already_recorded"]);
    expect((db.read("teamRuns/tr-claim")!.humanDecision as any).action).toBe("approved");
    expect(auditPaths()).toHaveLength(1);
  });
  it("a request made against an older state is refused", async () => {
    seedClaim();
    await post("tr-claim", { action: "escalated", expectedDecidedAt: null });
    const r = await post("tr-claim", approve(null), "admin-b");
    expect([r.status, r.json.error.code]).toEqual([409, "stale_decision_state"]);
  });
  it("an escalation may be followed by one final decision, which records what it followed", async () => {
    seedClaim();
    const esc = await post("tr-claim", { action: "escalated", expectedDecidedAt: null });
    expect((await post("tr-claim", { action: "escalated", expectedDecidedAt: esc.json.humanDecision.decidedAt }, "admin-b")).status).toBe(409);
    const fin = await post("tr-claim", approve(esc.json.humanDecision.decidedAt), "admin-b");
    expect(fin.status).toBe(200);
    expect(fin.json.humanDecision.integrity.previous).toEqual({ action: "escalated", decidedBy: "admin-a", decidedAt: esc.json.humanDecision.decidedAt });
    expect(auditPaths().map((p) => db.read(p)!.nextAction).sort()).toEqual(["approved", "escalated"]);
  });
  it("two admins deciding at the same moment: exactly one decision and one audit record survive", async () => {
    seedClaim();
    let second: Awaited<ReturnType<typeof post>> | undefined;
    db.hooks.afterTxReads = async (attempt) => {
      if (attempt === 0) second = await post("tr-claim", { action: "rejected", expectedDecidedAt: null }, "admin-b");
    };
    const first = await post("tr-claim", approve());
    expect(second!.status).toBe(200);
    expect([first.status, first.json.error.code]).toEqual([409, "stale_decision_state"]);
    expect(db.stats.retries).toBeGreaterThan(0);
    expect((db.read("teamRuns/tr-claim")!.humanDecision as any).action).toBe("rejected");
    expect(auditPaths()).toHaveLength(1);
  });
});

describe("version binding", () => {
  it("a projection superseded by a later synthesis cannot be decided", async () => {
    seedResearch("tr-research", {}, { synthesizedAt: ts("2026-07-28T00:00:00.000Z") });
    const r = await post("tr-research", approve());
    expect([r.status, r.json.error.code]).toEqual([409, "record_superseded"]);
    expect(db.writeLog).toEqual([]);
  });
  it("a projection with a newer projection of the same run (same team) cannot be decided", async () => {
    seedResearch();
    db.seed("teamRuns/tr-newer", { teamId: "team1", userId: "owner-uid", runId: "run-1", timestamp: ts("2026-07-29T00:00:00.000Z") });
    expect((await post("tr-research", approve())).json.error.code).toBe("record_superseded");
  });
  it("another team's or an adaptive projection of the run does not count as a newer version", async () => {
    seedResearch();
    db.seed("teamRuns/other-team", { teamId: "team2", runId: "run-1", timestamp: ts("2026-07-29T00:00:00.000Z") });
    db.seed("teamRuns/team1:run-1", { teamId: "team1", adaptive: true, runId: "run-1", timestamp: ts("2026-07-29T00:00:00.000Z") });
    expect((await post("tr-research", approve())).status).toBe(200);
  });
  it("a re-synthesis of the run landing during the decision makes the retried decision refuse", async () => {
    seedResearch();
    db.hooks.afterTxReads = async (attempt) => {
      if (attempt === 0) db.seed("runs/run-1", { userId: "owner-uid", synthesizedAt: ts("2026-07-29T00:00:00.000Z") });
    };
    const r = await post("tr-research", approve());
    expect([r.status, r.json.error.code]).toEqual([409, "record_superseded"]);
    expect(db.read("teamRuns/tr-research")!.humanDecision).toBeUndefined();
    expect(auditPaths()).toEqual([]);
  });
  it("a newer projection committed after the decision: the decision stays bound to its own version and reads as superseded", async () => {
    seedResearch();
    expect((await post("tr-research", approve())).status).toBe(200);
    db.seed("teamRuns/tr-newer", { teamId: "team1", userId: "owner-uid", runId: "run-1", timestamp: ts("2026-07-29T00:00:00.000Z") });
    db.seed("runs/run-1", { userId: "owner-uid", synthesizedAt: ts("2026-07-29T00:00:00.000Z") });
    const stored = db.read("teamRuns/tr-research")!;
    const state = teamReviewDecisionVersionState({
      runId: "run-1",
      projectionCreatedAt: T0,
      run: { synthesizedAt: "2026-07-29T00:00:00.000Z" },
      newerProjectionExists: true,
      decisionBinding: readTeamRunDecisionBinding("tr-research", stored),
    });
    expect(state).toBe("superseded");
    // and the newer projection carries no decision: nothing was inherited
    expect(db.read("teamRuns/tr-newer")!.humanDecision).toBeUndefined();
  });
  it("a projection whose version time is unreadable cannot be decided", async () => {
    seedClaim("tr-claim", { timestamp: "not a time" });
    expect((await post("tr-claim", approve())).json.error.code).toBe("record_version_unknown");
  });
});

describe("legacy, foreign and incomplete records fail safely", () => {
  it("an existing legacy decision (no binding) is never overwritten", async () => {
    seedClaim("tr-claim", { humanDecision: { action: "approved", decidedBy: "admin-b", decidedAt: "2026-07-27T01:00:00.000Z", notes: "" } });
    const r = await post("tr-claim", { action: "rejected", expectedDecidedAt: "2026-07-27T01:00:00.000Z" });
    expect([r.status, r.json.error.code]).toEqual([409, "decision_already_recorded"]);
    expect(readTeamRunDecisionBinding("tr-claim", db.read("teamRuns/tr-claim"))).toEqual({ bound: false });
  });
  it("an unreadable existing decision refuses rather than replacing it", async () => {
    seedClaim("tr-claim", { humanDecision: { action: "maybe" } });
    expect((await post("tr-claim", approve())).json.error.code).toBe("decision_unreadable");
  });
  it("an adaptive projection is refused (it has its own review route)", async () => {
    seedResearch("tr-research", { adaptive: true });
    expect((await post("tr-research", approve())).json.error.code).toBe("adaptive_projection");
  });
  it("a record naming both or neither canonical artifact is refused", async () => {
    seedClaim("both", { runId: "run-1" });
    seedClaim("neither", { verificationId: null });
    expect((await post("both", approve())).json.error.code).toBe("record_unbound");
    expect((await post("neither", approve())).json.error.code).toBe("record_unbound");
  });
  it("a Workspace-bound verification or run is not decidable through the legacy route", async () => {
    seedClaim();
    db.seed("verifications/v-1", { userId: "owner-uid", workspaceId: "ws-1" });
    expect((await post("tr-claim", approve())).status).toBe(404);
    seedResearch("tr-research", {}, { workspaceId: "ws-1" });
    expect((await post("tr-research", approve())).status).toBe(404);
    expect(db.writeLog).toEqual([]);
  });
  it("a missing canonical verification is 404", async () => {
    seedClaim();
    db.docs.delete("verifications/v-1");
    expect((await post("tr-claim", approve())).status).toBe(404);
  });
});

describe("readTeamRunDecisionBinding never accepts a binding that does not match its record", () => {
  it("copied, edited or owner-made bindings are unbound", async () => {
    seedClaim();
    await post("tr-claim", approve());
    const good = db.read("teamRuns/tr-claim")!;
    const hd = good.humanDecision as any;
    expect(readTeamRunDecisionBinding("tr-claim", good).bound).toBe(true);
    expect(readTeamRunDecisionBinding("other-id", good).bound).toBe(false);
    expect(readTeamRunDecisionBinding("tr-claim", { ...good, teamId: "team2" }).bound).toBe(false);
    expect(readTeamRunDecisionBinding("tr-claim", { ...good, verificationId: "v-2" }).bound).toBe(false);
    expect(readTeamRunDecisionBinding("tr-claim", { ...good, timestamp: ts("2026-07-28T00:00:00.000Z") }).bound).toBe(false);
    expect(readTeamRunDecisionBinding("tr-claim", { ...good, humanDecision: { ...hd, decidedBy: "owner-uid" } }).bound).toBe(false);
    expect(readTeamRunDecisionBinding("tr-claim", { ...good, humanDecision: { ...hd, integrity: { ...hd.integrity, v: 2 } } }).bound).toBe(false);
    expect(readTeamRunDecisionBinding("tr-claim", { ...good, humanDecision: { ...hd, integrity: undefined } }).bound).toBe(false);
    expect(readTeamRunDecisionBinding("tr-claim", { ...good, humanDecision: { ...hd, integrity: { ...hd.integrity, decidedByRecordOwner: true } } }).bound).toBe(false);
    expect(readTeamRunDecisionBinding("tr-claim", { ...good, humanDecision: { ...hd, integrity: { ...hd.integrity, decidedByRecordOwner: undefined } } }).bound).toBe(false);
  });
});
