/**
 * Phase FIRST-ADMIN-C7 — THE ONE GOVERNANCE ROUTE THAT WRITES, PROVEN.
 *
 * The C6-R3 review found that `/api/governance/review` — the only governance
 * route performing a cross-tenant WRITE — had no positive write anchor. Three
 * independent mutations survived the whole suite:
 *
 *   - deleting the primary `ref.set(patch)` entirely (80/80 green);
 *   - unwiring the test double's `set`/`update` from the spy;
 *   - both together WITH a real authorization-after-write defect, so an
 *     unauthorized cross-tenant write landed and went undetected.
 *
 * Root cause: the authorized case asserted only `status !== 403`, so every
 * `not.toHaveBeenCalled()` denial rested on wiring nothing tested.
 *
 * It also found the disabled-account gate unproven HERE: the only tests driving
 * this route mocked `@/lib/governance/authCheck` wholesale, so the live-record
 * check was never executed on the write path.
 *
 * This suite therefore mocks ONLY `firebase-admin` and two data helpers. The
 * REAL chain runs end to end: credential → resolveRequestIdentity →
 * resolveGovernanceRequestUser (including the live `disabled` read) →
 * resolveGovernanceVisibleUserIds → the review handler → the writes.
 */

const __PRIVILEGED_ENV_SNAPSHOT = {
  ADMIN_EMAILS: process.env.ADMIN_EMAILS,
  GOVERNANCE_ADMIN_EMAILS: process.env.GOVERNANCE_ADMIN_EMAILS,
};
afterAll(() => {
  for (const [key, value] of Object.entries(__PRIVILEGED_ENV_SNAPSHOT)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** Supported collections are derived from the route's own validator, not hand-listed. */
import { readFileSync } from "node:fs";
const ROUTE_SRC = readFileSync("app/api/governance/review/route.ts", "utf8");
const COLLECTIONS = ["runs", "verifications", "videoVerifications"] as const;
type Coll = (typeof COLLECTIONS)[number];

const REVIEWER = "reviewer-uid";
const OWNER_A = "owner-a";
const OWNER_B = "owner-b";
const NOW = Date.now();

let tokenClaims: Record<string, unknown> = {};
let liveRecord: Record<string, unknown> = {};
let planId = "full";
/** Owners whose OWN record assigns this reviewer — the sole grant (roadmap 4.2a, A1). */
let assignerUids: string[] = [];
/** Which documents exist, keyed `collection/id`. Missing => the route 404s. */
let existingDocs: Record<string, { userId: string }> = {};
/** The stored document for a seeded record: a settled legacy report (the only kind that takes a legacy decision). */
function storedData(rec: { userId: string }): Record<string, unknown> {
  return {
    userId: rec.userId, uid: rec.userId,
    userEmail: `${rec.userId}@test-invented.example`,
    question: `question-${rec.userId}`,
    governanceStatus: "needs_review",
    createdAt: { toMillis: () => NOW },
    status: "complete",
    synthesizedStructuredReport: { executiveSummary: `report-${rec.userId}` },
  };
}
/** The reference the queue would have shown for this research run (computed from the stored document). */
function shownContent(collection: string, runId: string): Record<string, unknown> {
  const rec = existingDocs[`${collection}/${runId}`];
  if (collection !== "runs") return {};
  // A missing run still gets a well-formed reference (a real client always sends one), so the request reaches the lookup.
  return { reviewedContent: rec ? legacyReviewedContent(storedData(rec)) : { profile: "rrc-v1/legacy-review", algorithm: "sha256", digest: "f".repeat(64) } };
}

/** Every write the handler performed, with full collection+id identity. */
type Write = { kind: "set" | "update" | "add"; collection: string; id: string; patch?: Record<string, unknown> };
let writes: Write[] = [];
/** Runs once, right after the next committed transaction (research deletion integrity tests). */
const afterNextCommit: { fn: (() => void) | null } = { fn: null };
const auditWrites: Array<Record<string, unknown>> = [];
jest.mock("@/lib/governance/auditLog", () => ({
  writeAuditEvent: async (e: Record<string, unknown>) => { auditWrites.push(e); },
}));

function docHandle(collection: string, id: string) {
  const key = `${collection}/${id}`;
  return {
    id,
    get: async () => {
      // users/{assigner}: the assigner's own record names this reviewer — the
      // grant the decision transaction re-validates (roadmap 4.2a).
      if (collection === "users") {
        const assigned = assignerUids.includes(id);
        return { exists: assigned, id, data: () => (assigned ? { governanceReviewerUid: REVIEWER } : undefined) };
      }
      const rec = existingDocs[key];
      return {
        exists: Boolean(rec),
        id,
        data: () => (rec ? storedData(rec) : undefined),
      };
    },
    set: async (patch: Record<string, unknown>) => { writes.push({ kind: "set", collection, id, patch }); },
    update: async (patch: Record<string, unknown>) => { writes.push({ kind: "update", collection, id, patch }); },
    // Research deletion integrity (2026-11-03): for a research run the audit row is created inside the guarded
    // transaction rather than through writeAuditEvent. It is recorded in the same `auditWrites` list, as the row the
    // route wrote.
    create: async (row: Record<string, unknown>) => {
      if (collection === "admin_audit_logs") auditWrites.push(row);
      else writes.push({ kind: "set", collection, id, patch: row });
    },
    collection: (sub: string) => ({
      add: async (patch: Record<string, unknown>) => { writes.push({ kind: "add", collection: `${collection}/${id}/${sub}`, id: "auto", patch }); },
      // A transactional auto-id event create (`tx.create(col.doc(), …)`) is the same document creation `add` made.
      doc: () => ({ create: async (patch: Record<string, unknown>) => { writes.push({ kind: "add", collection: `${collection}/${id}/${sub}`, id: "auto", patch }); } }),
      orderBy: () => ({ limit: () => ({ get: async () => ({ docs: [] }) }) }),
      get: async () => ({ docs: [] }),
    }),
  };
}
function collectionHandle(name: string) {
  const q: Record<string, unknown> = { };
  let assignerQuery = false;
  for (const m of ["orderBy", "limit", "select"]) q[m] = () => q;
  q.where = (f: string) => { if (name === "users" && f === "governanceReviewerUid") assignerQuery = true; return q; };
  q.get = async () => {
    if (!assignerQuery) return { docs: [], empty: true, size: 0 };
    return { docs: assignerUids.map((id) => ({ id, data: () => ({}) })), empty: assignerUids.length === 0, size: assignerUids.length };
  };
  return Object.assign(q, { doc: (id: string) => docHandle(name, id) });
}

jest.mock("@/lib/firebase/admin", () => ({
  // SEC-3 / S2-b correction: governance authentication is the privileged-access
  // guard's (structural pre-validation, one live read, revocation). The SDK
  // double reports the claims for a minted, well-formed credential, and the
  // live record carries the uid it was read for.
  adminAuth: {
    verifyIdToken: async () => ({ auth_time: Math.floor(Date.now() / 1000) - 600, ...tokenClaims, sub: (tokenClaims as { uid: string }).uid }),
    verifySessionCookie: async () => ({ auth_time: Math.floor(Date.now() / 1000) - 600, ...tokenClaims, sub: (tokenClaims as { uid: string }).uid }),
    getUser: async (uid: string) => ({ uid, ...liveRecord }),
  },
  getInitializedFirebaseProjectId: () => require("@/lib/admin/__tests__/privilegedRouteHarness").PROJECT_ID,
  adminDb: {
    collection: (n: string) => collectionHandle(n),
    // Transactions delegate to the same recorded doc handles, so every write the
    // route commits inside one is still captured in `writes`.
    // Writes are buffered and applied only when the callback completes, as a committed transaction would; the deletion
    // barrier's tombstone read (`runDeletionJobs/{id}`) resolves to "absent" like any unseeded document.
    runTransaction: async (fn: (txn: unknown) => Promise<unknown>) => {
      const after = afterNextCommit.fn;
      const buffered: Array<() => Promise<unknown>> = [];
      const result = await fn({
        get: (ref: { get: () => Promise<unknown> }) => ref.get(),
        set: (ref: { set: (p: unknown) => Promise<unknown> }, p: unknown) => void buffered.push(() => ref.set(p)),
        create: (ref: { create: (p: unknown) => Promise<unknown> }, p: unknown) => void buffered.push(() => ref.create(p)),
      });
      for (const w of buffered) await w();
      // Test hook: something (e.g. a deletion starting) that happens right AFTER this transaction committed.
      if (after) {
        afterNextCommit.fn = null;
        after();
      }
      return result;
    },
  },
  firebaseAdmin: { firestore: { Timestamp: { now: () => "TS", fromDate: () => "TS" }, FieldValue: { serverTimestamp: () => "TS" } } },
}));
jest.mock("@/lib/admin/entitlements", () => ({ getEffectiveEntitlements: async () => ({ planId }) }));

import { NextRequest } from "next/server";
import { mintCredential } from "@/lib/admin/__tests__/privilegedRouteHarness";
import { legacyReviewedContent } from "@/lib/governance/legacyReviewBinding";

const post = async (collection: Coll, runId: string) => {
  const { POST } = await import("@/app/api/governance/review/route");
  return POST(new NextRequest("http://localhost/api/governance/review", {
    method: "POST",
    headers: { authorization: `Bearer ${mintCredential("bearer", String((tokenClaims as { uid: string }).uid))}`, "content-type": "application/json" },
    body: JSON.stringify({ runId, collection, action: "approved", comment: "reviewed", ...shownContent(collection, runId) }),
  }));
};

/**
 * Posts with ATTACKER-CONTROLLED EXTRA FIELDS in the body. Every field here
 * names something the route must take from the credential or the stored
 * document instead.
 */
const postHostile = async (collection: Coll, runId: string, extra: Record<string, unknown>) => {
  const { POST } = await import("@/app/api/governance/review/route");
  return POST(new NextRequest("http://localhost/api/governance/review", {
    method: "POST",
    headers: { authorization: `Bearer ${mintCredential("bearer", String((tokenClaims as { uid: string }).uid))}`, "content-type": "application/json" },
    body: JSON.stringify({ runId, collection, action: "approved", comment: "reviewed", ...shownContent(collection, runId), ...extra }),
  }));
};

/**
 * The claimed owner is a PARAMETER, because the right hostile claim differs by
 * test and getting it wrong makes the test vacuous. A first version of this
 * suite hard-coded `ownerUid: OWNER_A` for every case — which happened to equal
 * the document's real owner on the audit-fidelity path, so the body-trusting
 * mutation injected exactly the value the assertion expected and survived. That
 * is masking-into-an-equal-expectation, inside the test written to catch it.
 *
 * So: claim an owner we CAN review when attacking AUTHORIZATION on a run we
 * cannot, and claim an owner we CANNOT review when attacking the ATTRIBUTION of
 * a run we can.
 */
const hostileBody = (claimedOwner: string) => ({
  ownerUid: claimedOwner,
  userId: claimedOwner,
  uid: "attacker-uid",        // claim a different caller
  by: "attacker-uid",
  email: "attacker@test-invented.example",
  visibleUserIds: [OWNER_A, OWNER_B], // claim a wider scope
  governanceStatus: "approved",
  emailVerified: true,
  disabled: false,
  admin: true,
});

const primaryWrites = (c: Coll, id: string) => writes.filter((w) => w.kind !== "add" && w.collection === c && w.id === id);
const eventWrites = () => writes.filter((w) => w.kind === "add");

beforeEach(() => {
  process.env.ADMIN_EMAILS = "";
  process.env.GOVERNANCE_ADMIN_EMAILS = "";
  planId = "full";
  assignerUids = [OWNER_A];
  tokenClaims = { uid: REVIEWER, email: "reviewer@test-invented.example", email_verified: true };
  liveRecord = { email: "reviewer@test-invented.example", emailVerified: true, disabled: false };
  writes = [];
  auditWrites.length = 0;
  afterNextCommit.fn = null;
  existingDocs = {};
  for (const c of COLLECTIONS) {
    existingDocs[`${c}/run-a`] = { userId: OWNER_A };
    existingDocs[`${c}/run-b`] = { userId: OWNER_B };
  }
});

describe("the route's supported collections are derived from source, not hand-listed", () => {
  it("every collection this suite exercises appears in the route's own validator", () => {
    for (const c of COLLECTIONS) expect(ROUTE_SRC).toContain(`"${c}"`);
    // And the validator names no collection this suite omits.
    const named = [...ROUTE_SRC.matchAll(/coll !== "([a-zA-Z]+)"/g)].map((m) => m[1]);
    expect(new Set(named)).toEqual(new Set(COLLECTIONS));
  });
});

describe("DOUBLE FIDELITY — the recorder cannot alias document identity", () => {
  /**
   * The security assertions below read the recorded `{collection, id}` of every
   * write. If the double mislabelled a write — recording an OWNER_B mutation as
   * OWNER_A, or one collection as another — a mis-targeted write would look
   * correct. The denial cases assert ZERO writes and so are immune, but the
   * POSITIVE case reads identity, so the recorder itself is pinned here.
   */
  it.each(COLLECTIONS)("%s: a write records the exact id it was addressed to", async (collection) => {
    writes = [];
    await collectionHandle(collection).doc("run-b").set({ marker: "b" });
    await collectionHandle(collection).doc("run-a").set({ marker: "a" });
    expect(writes.map((w) => `${w.collection}/${w.id}`)).toEqual([`${collection}/run-b`, `${collection}/run-a`]);
    expect(writes.map((w) => (w.patch as { marker?: string } | undefined)?.marker)).toEqual(["b", "a"]);
  });

  it("separate collections do not alias one another", async () => {
    writes = [];
    for (const c of COLLECTIONS) await collectionHandle(c).doc("run-a").set({ c });
    expect(writes.map((w) => w.collection)).toEqual([...COLLECTIONS]);
  });

  it("a sub-collection write records its full path", async () => {
    writes = [];
    await collectionHandle("runs").doc("run-a").collection("governanceEvents").add({ x: 1 });
    expect(writes[0].collection).toBe("runs/run-a/governanceEvents");
  });
});

describe.each(COLLECTIONS)("REVIEW WRITE — collection=%s", (collection) => {
  it("FIXTURE SELF-VALIDATION: both tenants' target documents genuinely exist", async () => {
    // Derived from the double's own state, not a hand-written anchor list.
    expect(existingDocs[`${collection}/run-a`]).toEqual({ userId: OWNER_A });
    expect(existingDocs[`${collection}/run-b`]).toEqual({ userId: OWNER_B });
    const a = await collectionHandle(collection).doc("run-a").get();
    const b = await collectionHandle(collection).doc("run-b").get();
    expect([a.exists, b.exists]).toEqual([true, true]);
  });

  it("THE POSITIVE ANCHOR: an authorized review performs EVERY required write", async () => {
    const res = await post(collection, "run-a");
    // Exact success status — not merely "not 403".
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ ok: true, runId: "run-a", newStatus: "approved" });

    // 1. the primary status mutation, on the EXACT collection and document
    const primary = primaryWrites(collection, "run-a");
    expect(primary).toHaveLength(1);
    expect(primary[0].patch).toMatchObject({ governanceStatus: "approved", governanceReviewedBy: REVIEWER });

    // 2. the audit event
    expect(auditWrites).toHaveLength(1);
    // AUDIT FIDELITY: the record must attribute the run to the owner named by
    // the DOCUMENT and the action to the authenticated caller. A mutation that
    // sourced either from the request body corrupts the audit trail without
    // changing a status code, and every other assertion here would still pass.
    expect(auditWrites[0]).toMatchObject({
      runId: "run-a",
      collection,
      byUid: REVIEWER,
      runOwnerUid: OWNER_A,
      action: "approved",
    });
    expect(auditWrites[0].runOwnerUid).not.toBe(OWNER_B);
    expect(auditWrites[0]).toMatchObject({ byUid: REVIEWER });

    // 3. the governanceEvents sub-collection write
    expect(eventWrites().map((w) => w.collection)).toEqual([`${collection}/run-a/governanceEvents`]);

    // Nothing touched the other tenant's document.
    expect(primaryWrites(collection, "run-b")).toEqual([]);
  });

  it("CROSS-TENANT DENIAL: reviewing OWNER_B is refused and writes NOTHING", async () => {
    const res = await post(collection, "run-b");
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
    expect(auditWrites).toEqual([]);
  });

  it("a DISABLED reviewer is refused on the real write route, through the real live-record check", async () => {
    liveRecord = { email: "reviewer@test-invented.example", emailVerified: true, disabled: true };
    const res = await post(collection, "run-a");
    expect(res.status).toBe(401);
    expect(writes).toEqual([]);
    expect(auditWrites).toEqual([]);
  });

  it("the same reviewer ENABLED succeeds — so the disabled denial is not blanket", async () => {
    liveRecord = { email: "reviewer@test-invented.example", emailVerified: true, disabled: false };
    expect((await post(collection, "run-a")).status).toBe(200);
    expect(primaryWrites(collection, "run-a")).toHaveLength(1);
  });

  it("an empty reviewer scope permits no review", async () => {
    assignerUids = [];
    const res = await post(collection, "run-a");
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
  });

  it("a MISSING target 404s and cannot serve as a positive control", async () => {
    delete existingDocs[`${collection}/run-a`];
    const res = await post(collection, "run-a");
    expect(res.status).toBe(404);
    expect(writes).toEqual([]);
  });
});

describe.each(COLLECTIONS)("HOSTILE REQUEST BODY — collection=%s", (collection) => {
  /**
   * Three mutations survived the whole suite before these existed: sourcing the
   * authorization owner, the recorded reviewer identity, or the audit record's
   * run owner from the request body. Each was an EQUIVALENT MUTANT only because
   * no test ever sent the field — the route was correct, but a regression to
   * body-trust would have been invisible, which is the same blind spot as an
   * assertion that cannot fail.
   *
   * Every field in HOSTILE_BODY names something the route must take from the
   * verified credential or the stored document.
   */
  it("FIXTURE SELF-VALIDATION: the hostile body names the fields under test, and its claims are false", () => {
    // Derived from the body actually sent, so this cannot drift from it.
    expect(Object.keys(hostileBody(OWNER_A))).toEqual(
      expect.arrayContaining(["ownerUid", "userId", "uid", "by", "email", "visibleUserIds"])
    );
    // A different caller, and a wider scope than the reviewer holds.
    expect(hostileBody(OWNER_A).uid).not.toBe(REVIEWER);
    expect(hostileBody(OWNER_A).visibleUserIds).toContain(OWNER_B);
    // THE CLAIM MUST CONTRADICT REALITY, or a body-trusting route passes by
    // coincidence: on the attribution path the claimed owner is NOT run-a's.
    expect(hostileBody(OWNER_B).ownerUid).not.toBe(existingDocs[`${collection}/run-a`].userId);
  });

  it("a body-claimed owner cannot make a foreign run reviewable", async () => {
    // run-b belongs to OWNER_B, who is NOT in this reviewer's scope. The body
    // claims otherwise, in every field a body-trusting implementation might read.
    // Claim an owner this reviewer CAN review, for a run they cannot.
    const res = await postHostile(collection, "run-b", hostileBody(OWNER_A));
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
    expect(auditWrites).toEqual([]);
  });

  it("a body-claimed scope cannot widen the reviewer's visibility", async () => {
    assignerUids = []; // no assigners: this reviewer may review nothing
    const res = await postHostile(collection, "run-a", hostileBody(OWNER_A));
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
    expect(auditWrites).toEqual([]);
  });

  it("on the AUTHORIZED path, identity still comes from the credential and the document", async () => {
    // Claim run-a belongs to OWNER_B — a value that DIFFERS from the document's
    // real owner, so trusting the body changes the recorded attribution.
    const res = await postHostile(collection, "run-a", hostileBody(OWNER_B));
    // POSITIVE ANCHOR: the request really did succeed, so the assertions below
    // are about a write that happened rather than one the body suppressed.
    expect(res.status).toBe(200);
    const primary = primaryWrites(collection, "run-a");
    expect(primary).toHaveLength(1);
    // The reviewer is the TOKEN's uid, never the body's.
    expect(primary[0].patch).toMatchObject({ governanceReviewedBy: REVIEWER });
    expect(primary[0].patch?.governanceReviewedBy).not.toBe("attacker-uid");
    // The audit owner is the DOCUMENT's owner, never the body's.
    expect(auditWrites).toHaveLength(1);
    expect(auditWrites[0]).toMatchObject({ byUid: REVIEWER, runOwnerUid: OWNER_A });
    expect(auditWrites[0].runOwnerUid).not.toBe(OWNER_B);
    expect(auditWrites[0].byUid).not.toBe("attacker-uid");
  });
});

describe("research deletion integrity — governance review of a research run", () => {
  it("a run whose deletion has started (tombstone) takes no decision: 404, and no status, audit row or event is written (review M-1)", async () => {
    existingDocs["runDeletionJobs/run-a"] = { userId: "n/a" }; // the deletion has started (tombstone written)
    const res = await post("runs", "run-a");
    expect(res.status).toBe(404);
    expect(primaryWrites("runs", "run-a")).toEqual([]);
    expect(auditWrites).toEqual([]);
    expect(eventWrites()).toEqual([]);
  });

  it("verifications and video documents are not research runs: their audit and event writes are unchanged", async () => {
    existingDocs["runDeletionJobs/run-a"] = { userId: "n/a" };
    for (const c of COLLECTIONS.filter((x) => x !== "runs")) {
      writes = [];
      auditWrites.length = 0;
      const res = await post(c, "run-a");
      expect(res.status).toBe(200);
      expect(auditWrites).toHaveLength(1);
      expect(eventWrites()).toHaveLength(1);
    }
  });

  it("a deletion that starts AFTER the decision committed (tombstone lands between the decision and its post-commit writes) gets no audit row and no event", async () => {
    afterNextCommit.fn = () => {
      existingDocs["runDeletionJobs/run-a"] = { userId: "n/a" };
    };
    const res = await post("runs", "run-a");
    expect(res.status).toBe(200); // the decision itself committed before the deletion started
    expect(afterNextCommit.fn).toBeNull(); // the hook ran
    expect(primaryWrites("runs", "run-a")).toHaveLength(1);
    expect(auditWrites).toEqual([]); // the guarded audit row was refused
    expect(eventWrites()).toEqual([]); // the guarded event was refused
  });

  it("a path-like runId (addressing a nested document) is rejected 400 before any read or write (review round 2 m-2)", async () => {
    existingDocs["runs/run-a/exports/e1"] = { userId: OWNER_A };
    const res = await post("runs", "run-a/exports/e1");
    expect(res.status).toBe(400);
    expect(writes).toEqual([]);
    expect(auditWrites).toEqual([]);
  });
});
