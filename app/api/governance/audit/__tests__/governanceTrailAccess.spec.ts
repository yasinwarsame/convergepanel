/**
 * Governance audit trail access (owner decision 2026-11-04, acceptance finding F-ACC-1).
 *
 * Defect: in the /governance Audit tab, a row for the viewer's own action on the viewer's OWN run was listed (and marked
 * `runOwnerIsViewer`), but its trail answered 403 "You don't have access to this run's audit events.", because the
 * drilldown checked the run owner against the reviewer scope (`visibleUserIds`), which for a full-plan reviewer is the
 * CURRENT assigners only and never the viewer.
 *
 * Contract after the fix (lib/governance/governanceTrailAccess.ts):
 *   - the run's authoritative owner may open its trail, which still shows only the viewer's own actions;
 *   - a reviewer the owner CURRENTLY assigns may open it (unchanged);
 *   - a former reviewer and an unrelated user stay refused (403);
 *   - the reviewer scope itself is NOT expanded;
 *   - the list marks each row `trailAvailable` by the same rule; the UI offers the trail control only when it is true.
 *
 * The REAL `runOwnerVisibleInGovernance` is used; only identity, the scope resolver and Firestore are mocked.
 */

const mockedResolveGovernanceRequestUser = jest.fn();
jest.mock("@/lib/governance/authCheck", () => ({
  resolveGovernanceRequestUser: (...args: any[]) => mockedResolveGovernanceRequestUser(...args),
}));
const mockedResolveVisibleUserIds = jest.fn();
jest.mock("@/lib/governance/governanceVisibleUserIds", () => {
  const actual = jest.requireActual("@/lib/governance/governanceVisibleUserIds");
  return {
    ...actual,
    resolveGovernanceVisibleUserIdsCached: (...args: any[]) => mockedResolveVisibleUserIds(...args),
  };
});
/** Team-bound runs (a `workspaceId` other than the owner's Personal binding) are classified invalid, as in Production. */
jest.mock("@/lib/workspaces/runWorkspaceIntegrity", () => ({
  validateRunWorkspaceAssociation: jest.fn(async (data: Record<string, unknown>) =>
    data && data.workspaceId === "team-ws" ? { classification: "invalid", reason: "team_bound" } : { classification: "legacy" }
  ),
}));
jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const parents = new Map<string, Record<string, unknown>>();
let auditRows: Array<{ id: string; data: Record<string, unknown> }> = [];
const governanceEventsByRun = new Map<string, Array<{ id: string; data: Record<string, unknown> }>>();
/** Every Firestore method the route may call is a READ. Any write method is absent, so an attempted write would throw. */
const mockAdminDb: any = {
  collection: (name: string) => {
    if (name === "admin_audit_logs") {
      const snap = () => ({ docs: auditRows.map((r) => ({ id: r.id, data: () => r.data })) });
      return {
        where: (_f: string, _op: string, runId: string) => ({
          limit: () => ({ select: () => ({ get: async () => ({ docs: auditRows.filter((r) => r.data.runId === runId).map((r) => ({ id: r.id, data: () => r.data })) }) }) }),
        }),
        orderBy: () => ({ limit: () => ({ select: () => ({ get: async () => snap() }) }) }),
        limit: () => ({ select: () => ({ get: async () => snap() }) }),
      };
    }
    return {
      doc: (id: string) => ({
        __path: `${name}/${id}`,
        get: async () => {
          const data = parents.get(`${name}/${id}`);
          return { exists: !!data, data: () => data };
        },
        collection: () => {
          const docs = () => (governanceEventsByRun.get(`${name}/${id}`) ?? []).map((r) => ({ id: r.id, data: () => r.data }));
          return { orderBy: () => ({ limit: () => ({ get: async () => ({ docs: docs() }) }) }), get: async () => ({ docs: docs() }) };
        },
      }),
    };
  },
  getAll: async (...args: any[]) => {
    const last = args[args.length - 1];
    const hasOpts = last && typeof last === "object" && "fieldMask" in last;
    const refs = hasOpts ? args.slice(0, -1) : args;
    const mask: string[] | undefined = hasOpts ? last.fieldMask : undefined;
    return refs.map((ref: any) => {
      if (ref.__path.startsWith("users/")) return { exists: true, data: () => ({ email: `${ref.__path.slice(6)}@example.com` }) };
      const full = parents.get(ref.__path);
      if (!full) return { exists: false, data: () => undefined };
      const masked: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(full)) if (!mask || mask.includes(k)) masked[k] = v;
      return { exists: true, data: () => masked };
    });
  },
};
jest.mock("@/lib/firebase/admin", () => ({ adminDb: mockAdminDb }));

import { NextRequest } from "next/server";
import { GET } from "@/app/api/governance/audit/route";
import { governanceTrailAccessible } from "@/lib/governance/governanceTrailAccess";
import { runOwnerVisibleInGovernance } from "@/lib/governance/governanceVisibleUserIds";

const ME = "viewer-me";
const ASSIGNER = "assigner-current";
const FORMER = "assigner-former";
const STRANGER = "unrelated-owner";
const OTHER_REVIEWER = "other-reviewer";
/** Production contract for a full-plan reviewer: the CURRENT assigners only, never the viewer. */
const MY_SCOPE = [ASSIGNER];
const FORBIDDEN = { ok: false, error: { code: "forbidden", message: "You don't have access to this run's audit events." } };
const CONCEALED = { ok: false, error: { code: "not_found", message: "Run not found." } };

function asViewer(uid: string, visibleUserIds: string[] | null) {
  mockedResolveGovernanceRequestUser.mockResolvedValueOnce({ ok: true, uid, email: `${uid}@example.com` });
  mockedResolveVisibleUserIds.mockResolvedValueOnce({ ok: true, visibleUserIds });
}
async function get(qs: string) {
  const res = await GET(new NextRequest(`http://localhost/api/governance/audit${qs}`));
  return { status: res.status, body: await res.json() };
}
function row(id: string, runId: string, extra: Record<string, unknown> = {}) {
  return { id, data: { action: "approved", byUid: ME, at: `2026-11-03T21:00:${id.slice(-2)}.000Z`, collection: "runs", runId, question: `question ${runId}`, ...extra } };
}
const trail = (runId: string, collection = "runs") => get(`?runId=${runId}&collection=${collection}`);

beforeEach(() => {
  jest.clearAllMocks();
  parents.clear();
  governanceEventsByRun.clear();
  parents.set("runs/own-run", { userId: ME });
  parents.set("runs/assigned-run", { userId: ASSIGNER });
  parents.set("runs/former-run", { userId: FORMER });
  parents.set("runs/stranger-run", { userId: STRANGER });
  auditRows = [];
});

describe("T1 — the run's owner opens their own trail", () => {
  it("200, and the trail holds only the viewer's own actions on that run", async () => {
    auditRows = [row("e01", "own-run"), row("e02", "own-run", { byUid: OTHER_REVIEWER }), row("e03", "assigned-run")];
    asViewer(ME, MY_SCOPE);
    const r = await trail("own-run");
    expect(r.status).toBe(200);
    expect(r.body.events.map((e: any) => e.id)).toEqual(["e01"]);
    expect(r.body.events[0].runOwnerIsViewer).toBe(true);
  });

  it("the same holds for the viewer's own Personal claim verification", async () => {
    parents.set("verifications/own-claim", { userId: ME });
    auditRows = [row("e04", "own-claim", { collection: "verifications" })];
    asViewer(ME, MY_SCOPE);
    const r = await trail("own-claim", "verifications");
    expect(r.status).toBe(200);
    expect(r.body.events.map((e: any) => e.id)).toEqual(["e04"]);
  });

  it("ownership is the PARENT's userId: a row that RECORDS the viewer as owner does not open someone else's run", async () => {
    auditRows = [row("e05", "former-run", { runOwnerUid: ME })];
    asViewer(ME, MY_SCOPE);
    expect(await trail("former-run")).toEqual({ status: 403, body: FORBIDDEN });
  });
});

describe("T2 — a reviewer the owner currently assigns (unchanged)", () => {
  it("200 with the viewer's own actions", async () => {
    auditRows = [row("e06", "assigned-run")];
    asViewer(ME, MY_SCOPE);
    const r = await trail("assigned-run");
    expect(r.status).toBe(200);
    expect(r.body.events.map((e: any) => e.id)).toEqual(["e06"]);
  });

  it("a support admin (global scope) still opens any trail", async () => {
    auditRows = [row("e07", "stranger-run")];
    asViewer(ME, null);
    expect((await trail("stranger-run")).status).toBe(200);
  });
});

describe("T3/T4 — a former reviewer and an unrelated user stay refused", () => {
  it("former reviewer: 403, even though the viewer acted on the run", async () => {
    auditRows = [row("e08", "former-run")];
    asViewer(ME, MY_SCOPE);
    expect(await trail("former-run")).toEqual({ status: 403, body: FORBIDDEN });
  });

  it("unrelated authenticated user: 403", async () => {
    asViewer(ME, MY_SCOPE);
    expect(await trail("stranger-run")).toEqual({ status: 403, body: FORBIDDEN });
  });

  it("a run with no recorded owner is not treated as the viewer's", async () => {
    parents.set("runs/ownerless-run", { question: "x" });
    asViewer(ME, MY_SCOPE);
    expect(await trail("ownerless-run")).toEqual({ status: 403, body: FORBIDDEN });
  });
});

describe("T5 — signed out", () => {
  it("401 before any owner or scope evaluation", async () => {
    mockedResolveGovernanceRequestUser.mockResolvedValueOnce({ ok: false });
    expect((await trail("own-run")).status).toBe(401);
    expect(mockedResolveVisibleUserIds).not.toHaveBeenCalled();
  });
});

describe("T6 — workspace isolation is unchanged for the owner", () => {
  it("the viewer's own Team-bound run: 404 concealed, not opened", async () => {
    parents.set("runs/own-team-run", { userId: ME, workspaceId: "team-ws" });
    auditRows = [row("e09", "own-team-run")];
    asViewer(ME, MY_SCOPE);
    expect(await trail("own-team-run")).toEqual({ status: 404, body: CONCEALED });
  });

  it("the viewer's own Workspace-bound claim: 404 concealed", async () => {
    parents.set("verifications/own-team-claim", { userId: ME, workspaceId: "team-ws" });
    asViewer(ME, MY_SCOPE);
    expect(await trail("own-team-claim", "verifications")).toEqual({ status: 404, body: CONCEALED });
  });

  it("a missing run: 404", async () => {
    asViewer(ME, MY_SCOPE);
    expect(await trail("no-such-run")).toEqual({ status: 404, body: CONCEALED });
  });
});

describe("T7 — the list marks trail availability by the same rule", () => {
  beforeEach(() => {
    parents.set("verifications/own-claim", { userId: ME });
    parents.set("verifications/assigned-claim", { userId: ASSIGNER });
    parents.set("verifications/former-claim", { userId: FORMER });
    parents.set("videoVerifications/own-video", { userId: ME });
    parents.set("runs/own-team-run", { userId: ME, workspaceId: "team-ws" });
    auditRows = [
      row("e11", "own-run"),
      row("e12", "assigned-run"),
      row("e13", "former-run"),
      row("e14", "own-claim", { collection: "verifications" }),
      row("e15", "own-team-run"),
      { id: "e16", data: { action: "policy_updated", byUid: ME, at: "2026-11-03T21:00:16.000Z", runId: "policy" } },
      // A legacy row that RECORDS the viewer as owner of someone else's run: availability must come from the parent.
      row("e17", "former-run", { action: "changes_requested", runOwnerUid: ME }),
      row("e18", "assigned-claim", { collection: "verifications" }),
      row("e19", "former-claim", { collection: "verifications" }),
      row("e20", "own-video", { collection: "videoVerifications" }),
    ];
  });

  const LISTED = ["e11", "e12", "e13", "e14", "e16", "e17", "e18", "e19", "e20"];

  it("own and current-assigner rows are openable; former-reviewer rows are listed but not openable", async () => {
    asViewer(ME, MY_SCOPE);
    const r = await get("");
    expect(r.status).toBe(200);
    const byId = Object.fromEntries(r.body.events.map((e: any) => [e.id, e.trailAvailable]));
    expect(byId).toEqual({
      e11: true, e12: true, e13: false, e14: true, e16: undefined,
      e17: false, e18: true, e19: false, e20: true,
    });
  });

  it("a support admin (global scope): every listed parent-backed row is openable", async () => {
    asViewer(ME, null);
    const r = await get("");
    const byId = Object.fromEntries(r.body.events.map((e: any) => [e.id, e.trailAvailable]));
    expect(byId).toEqual({
      e11: true, e12: true, e13: true, e14: true, e16: undefined,
      e17: true, e18: true, e19: true, e20: true,
    });
  });

  it.each([
    ["a full-plan reviewer", MY_SCOPE],
    ["a support admin", null],
  ] as Array<[string, string[] | null]>)("%s: every listed row agrees with what its drilldown actually answers", async (_l, scope) => {
    asViewer(ME, scope);
    const list = await get("");
    expect(list.body.events.map((e: any) => e.id).sort()).toEqual([...LISTED].sort());
    const parentBacked = list.body.events.filter((e: any) => e.runId !== "policy");
    expect(parentBacked).toHaveLength(LISTED.length - 1);
    for (const ev of parentBacked) {
      asViewer(ME, scope);
      const d = await trail(ev.runId, ev.collection ?? "runs");
      expect(`${ev.id}:${d.status === 200}`).toBe(`${ev.id}:${ev.trailAvailable}`);
    }
  });
});

describe("T8 — history, redaction and reviewer scope are unchanged", () => {
  it("the former reviewer's historical row is still listed, with the owner withheld and its text as stored", async () => {
    auditRows = [row("e21", "former-run", { question: "[redacted]", contentRedacted: true })];
    asViewer(ME, MY_SCOPE);
    const r = await get("");
    expect(r.body.events).toEqual([
      { id: "e21", action: "approved", byUid: ME, at: "2026-11-03T21:00:21.000Z", collection: "runs", runId: "former-run", question: "[redacted]", trailAvailable: false },
    ]);
  });

  it("the own-run arm does not touch the reviewer scope", () => {
    expect(runOwnerVisibleInGovernance(MY_SCOPE, ME)).toBe(false);
    expect(governanceTrailAccessible({ viewerUid: ME, visibleUserIds: MY_SCOPE, ownerUid: ME })).toBe(true);
    expect(MY_SCOPE).toEqual([ASSIGNER]);
  });

  it("the helper refuses empty identities and other owners", () => {
    expect(governanceTrailAccessible({ viewerUid: "", visibleUserIds: MY_SCOPE, ownerUid: "" })).toBe(false);
    expect(governanceTrailAccessible({ viewerUid: ME, visibleUserIds: MY_SCOPE, ownerUid: "" })).toBe(false);
    expect(governanceTrailAccessible({ viewerUid: ME, visibleUserIds: MY_SCOPE, ownerUid: FORMER })).toBe(false);
    expect(governanceTrailAccessible({ viewerUid: ME, visibleUserIds: MY_SCOPE, ownerUid: ASSIGNER })).toBe(true);
  });
});

describe("automated evaluation rows in the audit projection", () => {
  it("no evaluation row (applied or not) is ever displayed, so a refused evaluation can never read as having set a status", async () => {
    auditRows = [
      row("e31", "own-run", { action: "evaluated", nextStatus: "approved", applied: false, notAppliedReason: "evaluated_content_superseded" }),
      row("e32", "own-run", { action: "evaluated", nextStatus: "approved" }),
      row("e33", "own-run"),
    ];
    asViewer(ME, MY_SCOPE);
    const r = await trail("own-run");
    expect(r.status).toBe(200);
    expect(r.body.events.map((e: any) => e.id)).toEqual(["e33"]);
  });
  it("SOURCE CHECK (not behaviour): the projection reads and keeps applied/notAppliedReason for any future consumer", () => {
    const src = require("fs").readFileSync(require("path").join(process.cwd(), "app/api/governance/audit/route.ts"), "utf8");
    expect(src).toMatch(/"applied",\n  "notAppliedReason",\n\] as const;/);
    expect(src).toContain('...(raw.applied === false ? { applied: false as const } : {})');
  });
});

describe("system supersession events for authorised governance viewers only", () => {
  const sys = (id: string, runId: string, extra: Record<string, unknown> = {}) =>
    row(id, runId, { action: "automated_status_superseded", byUid: "system", byEmail: "system", prevStatus: "approved", nextStatus: "needs_review", reason: "content_regenerated", question: undefined, ...extra });
  const ids = (r: { body: any }) => (r.body.events ?? []).map((e: any) => e.id);

  it("drilldown: the run's owner sees the supersession of their run, still not another reviewer's decision", async () => {
    auditRows = [sys("s01", "own-run"), row("s02", "own-run", { byUid: OTHER_REVIEWER, comment: "other reviewer's note" })];
    asViewer(ME, MY_SCOPE);
    const r = await trail("own-run");
    expect(r.status).toBe(200);
    expect(ids(r)).toEqual(["s01"]);
    expect(JSON.stringify(r.body)).not.toContain("other reviewer's note");
  });
  it("drilldown: a reviewer the owner currently assigns sees it", async () => {
    auditRows = [sys("s03", "assigned-run")];
    asViewer(ME, MY_SCOPE);
    expect(ids(await trail("assigned-run"))).toEqual(["s03"]);
  });
  it("drilldown: a governance administrator (global scope) sees it", async () => {
    auditRows = [sys("s04", "stranger-run")];
    asViewer(ME, null);
    expect(ids(await trail("stranger-run"))).toEqual(["s04"]);
  });
  it("drilldown: a former reviewer and an unrelated user are refused (403), exactly as before", async () => {
    auditRows = [sys("s05", "former-run"), sys("s06", "stranger-run")];
    asViewer(ME, MY_SCOPE);
    expect((await trail("former-run")).body).toEqual(FORBIDDEN);
    asViewer(ME, MY_SCOPE);
    expect((await trail("stranger-run")).body).toEqual(FORBIDDEN);
  });
  it("global list: only supersessions of runs whose trail the viewer may open (own, currently assigned); never another tenant's", async () => {
    auditRows = [sys("s07", "own-run"), sys("s08", "assigned-run"), sys("s09", "former-run"), sys("s10", "stranger-run"), row("s11", "stranger-run", { byUid: OTHER_REVIEWER })];
    asViewer(ME, MY_SCOPE);
    const r = await get("");
    expect(r.status).toBe(200);
    expect(ids(r).sort()).toEqual(["s07", "s08"]);
  });
  it("global list: a Team-bound run's supersession stays concealed (containment unchanged)", async () => {
    parents.set("runs/team-run", { userId: ME, workspaceId: "team-ws" });
    auditRows = [sys("s12", "team-run")];
    asViewer(ME, MY_SCOPE);
    expect(ids(await get(""))).toEqual([]);
  });
  it("a system row never carries a comment, and only the allow-listed action is shown (evaluations stay hidden)", async () => {
    auditRows = [sys("s13", "own-run", { comment: "should not leak" }), row("s14", "own-run", { action: "evaluated", byUid: "system", nextStatus: "approved" }), row("s15", "own-run", { action: "approved", byUid: "system" })];
    asViewer(ME, MY_SCOPE);
    const r = await trail("own-run");
    expect(ids(r)).toEqual(["s13"]);
    expect(r.body.events[0].comment).toBeUndefined();
  });
  it("a claim/video system row is not covered by the allow-list", async () => {
    parents.set("verifications/own-claim", { userId: ME });
    auditRows = [sys("s16", "own-claim", { collection: "verifications" })];
    asViewer(ME, MY_SCOPE);
    expect(ids(await trail("own-claim", "verifications"))).toEqual([]);
  });
  it("missing authentication is denied before any read", async () => {
    mockedResolveGovernanceRequestUser.mockResolvedValueOnce({ ok: false, status: 401 });
    auditRows = [sys("s17", "own-run")];
    const r = await get("");
    expect(r.status).toBe(401);
    expect(mockedResolveVisibleUserIds).not.toHaveBeenCalled();
  });
  it("a viewer without the governance plan gets the plan refusal, not the events", async () => {
    mockedResolveGovernanceRequestUser.mockResolvedValueOnce({ ok: true, uid: ME, email: `${ME}@example.com` });
    mockedResolveVisibleUserIds.mockResolvedValueOnce({ ok: false, kind: "plan_required" });
    auditRows = [sys("s18", "own-run")];
    const r = await get("");
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).not.toContain("s18");
  });
});
