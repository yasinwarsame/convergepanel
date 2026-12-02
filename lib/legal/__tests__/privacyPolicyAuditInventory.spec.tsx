/**
 * PR #342 (owner directives 2026-12-01, R2-MAJOR-3 and round 4): repository-wide, source-aware inventory of audit and
 * activity-log writers, tied to the public Privacy Policy's audit disclosure.
 *
 * Discovery (fail closed):
 *  1. Every Firestore collection name used in app/ and lib/ is found: string literals in `.collection(...)` /
 *     `.collectionGroup(...)`, and identifiers resolved through `const X = "name"` and alias chains (`const Y = X`).
 *     Each name must be classified AUDIT or NON_AUDIT; a new collection fails until it is classified.
 *  2. Call sites with a non-constant collection argument (`collection(variable)`) must be on DYNAMIC_SITES with a reason.
 *  3. A file "touches audit" if it names an AUDIT collection, uses an identifier that resolves to one (aliases included,
 *     across files), or calls a shared audit helper (indirect writers). Every such file must be in INVENTORY.
 * Classification: INVENTORY records each file's role, the audit collections involved and the content classes it can
 * store; each class needs code evidence and must be disclosed on the policy. Retention for every AUDIT collection today:
 * no TTL (see firestore.indexes.json) and not removed by account deletion; research-run deletion redacts some rows.
 * This test reads source only. It does not change any writer's runtime behaviour.
 */
import fs from "fs";
import path from "path";
import { renderToStaticMarkup } from "react-dom/server";
import PrivacyPage from "@/app/privacy/page";

const ROOT = path.resolve(__dirname, "../../..");
/** Every dynamic pattern in this spec is built through this: all regex metacharacters, including `\\`, are escaped. */
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const AUDIT = new Set([
  "admin_audit_logs", "workspaceMembershipEvents", "auditEvents", "governanceEvents", "reportReviewEvents", "projectEvents",
  "humanReviewHistory", "humanReviewAssignmentHistory", "humanReviewPanelHistory", "failed_governance_audits", "runDeletionJobs", "events",
]);
const NON_AUDIT = new Set([
  "appConfig", "exports", "humanReviewAssignment", "humanReviewPanel", "humanReviewVotes", "projects", "rate_limits", "runSnapshotLocks",
  "runs", "sourceAuthority", "teamRuns", "teams", "users", "verifications", "videoVerifications", "workspaceInvitationKeys",
  "workspaceInvitations", "workspaceMemberships", "workspaces", "reportReviewCycles", "reportReviewSnapshots", "opsSessionCallerCounts",
  "teamWorkspaceSeatAdmission", "teamWorkspaceCanaryCapacity", "billingCheckoutLeases", "adaptiveDisplayResults",
]);
/** Shared audit helpers: any caller is an indirect audit writer. */
const HELPERS = /\b(writeAuditEvent|writeAuditLog|writeGuardedGovernanceAuditRow|writeAdaptive\w*AdminAuditEvent|writeReportReviewWorkspaceAuditEvent|buildWorkspaceMembershipEventDocData|writeProjectEvent|createUserSnapshot)\s*\(/;
/** Modules that build audit paths for others: any importer is an indirect audit writer. */
const HELPER_MODULES = /from\s+["'][^"']*\/(adaptiveGovernanceSeedPlan|projectEvents|writeTeamProjectEventSafely|workspaceMembershipEvents|reportReviewWorkspaceAudit)["']/;
/** `collection(<non-constant>)` sites: run/verification parent collections and config paths; reviewed. */
const DYNAMIC_SITES = new Set([
  "app/api/admin/runs/[runId]/route.ts::collection", "app/api/governance/audit/backfill/route.ts::collection",
  "app/api/governance/audit/route.ts::p.collection", "app/api/governance/audit/route.ts::collection",
  "app/api/governance/queue/route.ts::collection", "app/api/governance/review/route.ts::collection",
  "app/api/user/run-governance/route.ts::collection", "app/api/user/verifications/[verificationId]/route.ts::collection",
  "lib/firestore/researchDeletion.ts::group", "lib/governance/evaluateAndStore.ts::params.collection",
  "lib/governance/governanceBackfill.ts::collection", "lib/governance/governancePolicyStore.ts::GOVERNANCE_POLICY_DOC_PATH.collection",
  "lib/governance/legacyReviewReadDomain.ts::collection",
  "scripts/cleanup-adaptive-multi-reviewer-e2e.ts::`runs/${runId}/${subcollection}`",
  // root-level .doc(path): appConfig/modelKeys (config, not audit); e2e seed/cleanup paths (synthetic, classified "seed")
  "lib/keyStore.firestore.ts::root.doc(MODEL_KEYS_DOC)",
  "scripts/cleanup-adaptive-multi-reviewer-e2e.ts::root.doc(p)",
  "scripts/seed-adaptive-multi-reviewer-e2e.ts::root.doc(write.path)", "lib/governance/workspaceGovernanceSummaryFirestore.ts::spec.collection",
]);

type Content = "excerpt200" | "email" | "fullQuestion" | "comment" | "videoFileName" | "projectName" | "billingSnapshot" | "staffNote";
type Role = "writer" | "helper" | "reader" | "redactor" | "constants" | "seed";
interface Entry { role: Role; content: Content[] }

const INVENTORY: Record<string, Entry> = {
  // admin_audit_logs
  "lib/governance/auditLog.ts": { role: "helper", content: ["excerpt200"] },
  "lib/governance/governanceAuditRow.ts": { role: "helper", content: ["excerpt200"] },
  "lib/admin/auditLog.ts": { role: "helper", content: ["billingSnapshot"] },
  "lib/governance/evaluateAndStore.ts": { role: "writer", content: ["excerpt200", "email"] },
  "app/api/governance/review/route.ts": { role: "writer", content: ["excerpt200", "email", "comment", "videoFileName"] },
  "app/api/admin/runs/[runId]/route.ts": { role: "writer", content: ["excerpt200", "email", "comment", "videoFileName"] },
  "app/api/governance/audit/backfill/route.ts": { role: "writer", content: ["excerpt200", "email", "comment"] },
  "app/api/governance/policy/route.ts": { role: "writer", content: ["email", "comment"] },
  "app/api/admin/users/[uid]/override/route.ts": { role: "writer", content: ["email", "billingSnapshot", "staffNote"] },
  "app/api/admin/users/[uid]/stripe/cancel/route.ts": { role: "writer", content: ["email", "billingSnapshot"] },
  "app/api/admin/users/[uid]/stripe/reactivate/route.ts": { role: "writer", content: ["email", "billingSnapshot"] },
  "app/api/admin/users/[uid]/stripe/sync/route.ts": { role: "writer", content: ["email", "billingSnapshot"] },
  "lib/admin/systemAdminClaimSafety.ts": { role: "helper", content: ["email"] },
  // admin_audit_logs, adaptive review/export (content-free by contract: ids, statuses, counts only)
  "app/api/teams/adaptive-runs/[runId]/assignment/route.ts": { role: "writer", content: [] },
  "app/api/teams/adaptive-runs/[runId]/decision/route.ts": { role: "writer", content: [] },
  "app/api/teams/adaptive-runs/[runId]/review-panel/finalize/route.ts": { role: "writer", content: [] },
  "app/api/teams/adaptive-runs/[runId]/review-panel/override/route.ts": { role: "writer", content: [] },
  "app/api/user/runs/[runId]/decision/route.ts": { role: "writer", content: [] },
  "app/api/user/runs/[runId]/export/route.ts": { role: "writer", content: [] },
  "app/api/user/runs/[runId]/exports/[exportId]/route.ts": { role: "writer", content: [] },
  "app/api/workspaces/[workspaceId]/runs/[runId]/export/route.ts": { role: "writer", content: [] },
  "app/api/workspaces/[workspaceId]/runs/[runId]/exports/[exportId]/route.ts": { role: "writer", content: [] },
  "lib/governance/adaptiveHumanReviewAssignmentRepair.ts": { role: "writer", content: [] },
  "lib/governance/adaptivePanelFinalizationRepair.ts": { role: "writer", content: [] },
  "lib/governance/adaptivePanelOverrideRepair.ts": { role: "writer", content: [] },
  "lib/governance/adaptiveReviewArtifactRepair.ts": { role: "writer", content: [] },
  "lib/governance/personalReviewerAssignment.ts": { role: "writer", content: [] },
  "lib/workspaces/workspaceReviewMutations.ts": { role: "writer", content: [] },
  "lib/workspaces/workspaceReviewPanelMutations.ts": { role: "writer", content: [] },
  // governanceEvents / humanReview*History / auditEvents (per-run review history, policy changes)
  "lib/firestore/runs.ts": { role: "writer", content: ["email", "comment"] },
  "lib/governance/governanceBackfill.ts": { role: "writer", content: ["email"] },
  // Writes the policy-change audit event itself: byEmail and the full comment (auditEvents). Pinned below.
  "lib/governance/governancePolicyStore.ts": { role: "writer", content: ["email", "comment"] },
  "lib/workspaces/resubmitWorkspaceReview.ts": { role: "writer", content: [] },
  // workspaceMembershipEvents / reportReviewEvents / projectEvents / source-standing events
  "lib/workspaces/workspaceMembershipEvents.ts": { role: "helper", content: ["fullQuestion", "projectName"] },
  "lib/workspaces/reportReviewWorkspaceAudit.ts": { role: "helper", content: ["fullQuestion"] },
  "lib/workspaces/reportReviewAssignmentAudit.ts": { role: "writer", content: ["fullQuestion"] },
  "lib/workspaces/reportReviewDecisionMutation.ts": { role: "writer", content: ["fullQuestion"] },
  "lib/workspaces/reportReviewMutations.ts": { role: "writer", content: ["fullQuestion"] },
  "lib/workspaces/reportReviewCollections.ts": { role: "constants", content: [] },
  "lib/firestore/teamRunSnapshots.ts": { role: "writer", content: ["fullQuestion", "projectName"] },
  "lib/projects/setTeamRunAssignee.ts": { role: "writer", content: ["fullQuestion", "projectName"] },
  "lib/firestore/teamProjects.ts": { role: "writer", content: ["projectName"] },
  "lib/firestore/workspaceMemberships.ts": { role: "writer", content: [] },
  "lib/sourceStanding/standingFirestore.ts": { role: "writer", content: [] },
  "lib/projects/projectEvents.ts": { role: "helper", content: [] },
  "lib/projects/writeTeamProjectEventSafely.ts": { role: "writer", content: [] },
  // Team project routes: call writeTeamProjectEventSafely (imported as writeSafely). projectEvents.ts writes a fixed field
  // list (ids, event type, timestamp), so no caller argument can add content (pinned below).
  "app/api/workspaces/[workspaceId]/projects/route.ts": { role: "writer", content: [] },
  "app/api/workspaces/[workspaceId]/projects/[projectId]/route.ts": { role: "writer", content: [] },
  "app/api/workspaces/[workspaceId]/projects/[projectId]/archive/route.ts": { role: "writer", content: [] },
  "app/api/workspaces/[workspaceId]/projects/[projectId]/restore/route.ts": { role: "writer", content: [] },
  "app/api/workspaces/[workspaceId]/projects/[projectId]/research/snapshots/route.ts": { role: "writer", content: [] },
  "app/api/workspaces/[workspaceId]/runs/[runId]/project/route.ts": { role: "writer", content: [] },
  "app/api/user/projects/route.ts": { role: "writer", content: [] },
  "app/api/user/projects/[projectId]/route.ts": { role: "writer", content: [] },
  "app/api/user/projects/[projectId]/archive/route.ts": { role: "writer", content: [] },
  "app/api/user/projects/[projectId]/restore/route.ts": { role: "writer", content: [] },
  "app/api/user/runs/[runId]/project/route.ts": { role: "writer", content: [] },
  // failed_governance_audits (error records, no submitted content)
  "app/api/verify-video/route.ts": { role: "writer", content: [] },
  "app/api/workspaces/[workspaceId]/video-verifications/route.ts": { role: "writer", content: [] },
  // operator scripts (scripts/): run by staff against Production
  // Writes to admin_audit_logs the record built by lib/admin/systemAdminClaimSafety.ts buildClaimAuditRecord, which sets
  // adminEmail/targetEmail: the writer declares email (BUILT_BY; builder keys checked in REVIEWED_AUDIT_PAYLOADS).
  "scripts/admin/set-system-admin-claim.ts": { role: "writer", content: ["email"] },
  "scripts/cleanup-adaptive-multi-reviewer-e2e.ts": { role: "redactor", content: [] },
  // end-to-end test seeding: synthetic records only, built by the seed plan (imported only by these two scripts)
  "lib/governance/adaptiveGovernanceSeedPlan.ts": { role: "seed", content: [] },
  "scripts/seed-adaptive-multi-reviewer-e2e.ts": { role: "seed", content: [] },
  // readers and redactors
  "app/api/admin/users/[uid]/details/route.ts": { role: "reader", content: [] },
  "app/api/governance/audit/route.ts": { role: "reader", content: [] },
  "app/api/teams/adaptive-runs/[runId]/history/route.ts": { role: "reader", content: [] },
  "app/api/user/runs/[runId]/governance/route.ts": { role: "reader", content: [] },
  "app/api/user/runs/[runId]/review-history/route.ts": { role: "reader", content: [] },
  "app/api/user/runs/[runId]/route.ts": { role: "reader", content: [] },
  "lib/workspaces/listWorkspaceAuditEvents.ts": { role: "reader", content: [] },
  "lib/workspaces/reportReviewContext.ts": { role: "reader", content: [] },
  "lib/firestore/researchDeletionBarrier.ts": { role: "reader", content: [] },
  "lib/firestore/researchDeletion.ts": { role: "redactor", content: [] },
};

const DISCLOSURE: Record<Content, string> = {
  excerpt200: "the first 200 characters of a question or claim you submitted",
  email: "email addresses and account identifiers",
  fullQuestion: "your full research question (in team workspace entries)",
  comment: "review comments and conditions and policy comments in full",
  videoFileName: "video file names and video details",
  projectName: "project names",
  billingSnapshot: "before-and-after snapshots of your plan, billing and subscription details, including Stripe customer and subscription identifiers",
  staffNote: "the staff member's free-text note",
};
/** Evidence in comment-stripped code; written-field patterns rather than bare words. */
const EVIDENCE: Record<Content, RegExp> = {
  excerpt200: /\.(substring|slice)\(0, 200\)/,
  email: /\b(runOwnerEmail|byEmail|targetEmail|actorEmail|adminEmail)\s*[:,]|getUserEmail\(|\brecord\.(targetEmail|adminEmail)\s*=/,
  fullQuestion: /\brunQuestion(Snapshot)?\b/,
  comment: /\bcomment\s*[:,}]/,
  videoFileName: /fileName/,
  projectName: /\bprojectName\s*[:,]/,
  billingSnapshot: /createUserSnapshot\(|stripeCustomerId:\s*userData/,
  staffNote: /metadata: \{[^}]*\breason\b/,
};

/** Writers that persist an audit record built by a function in another module (reviewed; see REVIEWED_AUDIT_PAYLOADS). */
const BUILT_BY: Record<string, string> = {
  "scripts/admin/set-system-admin-claim.ts": "lib/admin/systemAdminClaimSafety.ts",
};

// ---------- discovery (pure; also unit-tested on synthetic sources below) ----------
type Sources = Map<string, string>;
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

function resolveConstants(sources: Sources): Map<string, string> {
  const vals = new Map<string, string>();
  for (const c of sources.values()) {
    for (const m of c.matchAll(/const\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*[^=;]+)?=\s*["']([A-Za-z0-9_]+)["']\s*(?:as const)?\s*;/g)) {
      if (!vals.has(m[1])) vals.set(m[1], m[2]);
    }
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const c of sources.values()) {
      for (const m of c.matchAll(/const\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*[^=;]+)?=\s*([A-Za-z_][A-Za-z0-9_]*)\s*;/g)) {
        if (!vals.has(m[1]) && vals.has(m[2])) {
          vals.set(m[1], vals.get(m[2])!);
          changed = true;
        }
      }
    }
  }
  return vals;
}

/** Collection names at the collection positions (0, 2, 4, ...) of a Firestore path; `${...}` segments are dynamic. */
function pathCollections(pathText: string, collectionFirst: boolean): { names: string[]; dynamic: boolean } {
  const segs = pathText.split("/").filter((x) => x.length > 0);
  const names: string[] = [];
  let dynamic = false;
  segs.forEach((seg, i) => {
    if ((i % 2 === 0) !== collectionFirst) return;
    if (/^[A-Za-z0-9_]+$/.test(seg)) names.push(seg);
    else dynamic = true;
  });
  return { names, dynamic };
}

/** Text of the call's first argument list, balanced over (), [] and {} (string-literal aware enough for paths). */
function argsAt(c: string, open: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < c.length; i++) {
    const ch = c[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch) && --depth === 0) return c.slice(open + 1, i).trim();
  }
  return c.slice(open + 1).trim();
}
/** Split top-level comma-separated arguments. */
function splitArgs(a: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < a.length; i++) {
    const ch = a[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (ch === "," && depth === 0) {
      out.push(a.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(a.slice(start).trim());
  return out.filter((x) => x.length > 0);
}

function discover(sources: Sources, audit: Set<string>, nonAudit: Set<string>) {
  const vals = resolveConstants(sources);
  const unclassified = new Set<string>();
  const dynamic = new Set<string>();
  const classify = (name: string) => {
    if (!audit.has(name) && !nonAudit.has(name)) unclassified.add(name);
  };
  for (const [file, c] of sources) {
    // .collection(...) / .collectionGroup(...) with any argument shape (balanced, so call expressions are seen).
    for (const m of c.matchAll(/\.(?:collection|collectionGroup)\(/g)) {
      const arg = argsAt(c, m.index! + m[0].length - 1);
      const lit = arg.match(/^(["'])([^"'`]*)\1$/);
      const tpl = arg.match(/^`([^`]*)`$/);
      if (lit || tpl) {
        const r = pathCollections((lit ? lit[2] : tpl![1]), true);
        r.names.forEach(classify);
        if (r.dynamic) dynamic.add(`${file}::${arg}`);
      } else if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(arg)) {
        const v = vals.get(arg);
        if (v === undefined) dynamic.add(`${file}::${arg}`);
        else classify(v);
      } else {
        dynamic.add(`${file}::${arg}`); // conditional, call, concatenation: reviewed by hand
      }
    }
    // Modular SDK: collection(db, "a", id, "b"), doc(db, "a", id), collectionGroup(db, "a"); names at path positions.
    for (const m of c.matchAll(/(?<![.\w])(collection|collectionGroup|doc)\(/g)) {
      const parts = splitArgs(argsAt(c, m.index! + m[0].length - 1));
      if (parts.length < 2) continue; // not the modular form (e.g. a local helper named doc(x))
      const segs = parts.slice(1);
      segs.forEach((seg, i) => {
        if (i % 2 !== 0) return; // document ids
        const lit = seg.match(/^(["'`])([A-Za-z0-9_/${}.]+)\1$/);
        if (lit && !lit[2].includes("${")) pathCollections(lit[2], true).names.forEach(classify);
        else if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(seg) && vals.has(seg)) classify(vals.get(seg)!);
        else dynamic.add(`${file}::${m[1]}(${seg})`);
      });
    }
    // Root-level path reads/writes: db.doc(pathVariable) / adminDb!.doc(...) take full paths, so a variable is dynamic.
    for (const m of c.matchAll(/\b(?:adminDb!?|db|firestore)\.doc\(/g)) {
      const arg = argsAt(c, m.index! + m[0].length - 1);
      if (!/^(["'`])[^"'`]*\1$/.test(arg)) dynamic.add(`${file}::root.doc(${arg})`);
    }
    // .doc("a/b/c/d") and .doc(`a/${x}/c/${y}`) full paths: collection names at even positions.
    for (const m of c.matchAll(/\.doc\(\s*(?:(["'])([^"'`]*\/[^"'`]*)\1|`([^`]*\/[^`]*)`)\s*\)/g)) {
      const r = pathCollections(m[2] ?? m[3], true);
      r.names.forEach(classify);
      if (r.dynamic) dynamic.add(`${file}::doc(${m[2] ?? m[3]})`);
    }
  }
  const aliases = [...vals].filter(([, v]) => audit.has(v)).map(([k]) => k);
  // A name counts when quoted, or as a whole segment inside a path string ("runs/x/governanceEvents").
  const names = [...audit].map((n) => `["'\`/]${escapeRegExp(n)}(?=["'\`/])`);
  const tokens = new RegExp([...names, ...aliases.map((a) => `\\b${escapeRegExp(a)}\\b`)].join("|"));
  const touching = [...sources].filter(([, c]) => tokens.test(c) || HELPERS.test(c) || HELPER_MODULES.test(c)).map(([f]) => f).sort();
  return { touching, unclassified: [...unclassified].sort(), dynamic, aliases };
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "__tests__" || e.name === "node_modules") continue;
      walk(rel, out);
    } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(e.name) && !/\.(spec|test)\.(tsx?|[cm]?js)$/.test(e.name)) out.push(rel);
  }
  return out;
}
const REPO: Sources = new Map([...walk("app"), ...walk("lib"), ...walk("scripts"), ...walk("components"), ...walk("hooks")].map((f) => [f, stripComments(fs.readFileSync(path.join(ROOT, f), "utf8"))]));
const found = discover(REPO, AUDIT, NON_AUDIT);
const text = (html: string) =>
  html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const privacy = text(renderToStaticMarkup(<PrivacyPage />));

describe("discovery is complete and fails closed", () => {
  it("every collection name in the codebase is classified audit or non-audit (a new collection fails here)", () => {
    expect(found.unclassified).toEqual([]);
  });
  it("every dynamic collection(...) call site is reviewed (a new dynamic site fails here)", () => {
    expect([...found.dynamic].filter((s) => !DYNAMIC_SITES.has(s)).sort()).toEqual([]);
    expect([...DYNAMIC_SITES].filter((s) => !found.dynamic.has(s)).sort()).toEqual([]);
  });
  it("constant aliases of audit collections are resolved, including alias chains", () => {
    expect(found.aliases).toEqual(
      expect.arrayContaining(["GOVERNANCE_AUDIT_COLLECTION", "WORKSPACE_AUDIT_COLLECTION", "RUN_DELETION_JOBS_COLLECTION", "REPORT_REVIEW_EVENTS_COLLECTION"])
    );
  });
  it("every file that touches an audit collection, alias or helper is classified (a new writer fails here)", () => {
    expect(found.touching.length).toBeGreaterThanOrEqual(60);
    expect(found.touching.filter((f) => !(f in INVENTORY))).toEqual([]);
  });
  it("no inventory entry is stale", () => {
    expect(Object.keys(INVENTORY).filter((f) => !found.touching.includes(f))).toEqual([]);
  });
});

describe("discovery detects new and aliased writers (negative tests on synthetic sources)", () => {
  const base = (extra: [string, string][]) => new Map<string, string>([["lib/known.ts", 'db.collection("users").doc(x).get();'], ...extra]);
  it("a writer that aliases an audit collection through a local constant", () => {
    const r = discover(base([["lib/new.ts", 'const MY_LOG = "admin_audit_logs"; await db.collection(MY_LOG).add({ a: 1 });']]), AUDIT, NON_AUDIT);
    expect(r.touching).toContain("lib/new.ts");
  });
  it("a writer that uses a constant exported from another file, through an alias chain", () => {
    const r = discover(
      base([
        ["lib/consts.ts", 'export const BASE_LOG = "workspaceMembershipEvents"; export const TEAM_LOG = BASE_LOG;'],
        ["lib/writer.ts", 'import { TEAM_LOG } from "./consts"; await db.collection(TEAM_LOG).add({ runQuestion: q });'],
      ]),
      AUDIT,
      NON_AUDIT
    );
    expect(r.touching).toEqual(expect.arrayContaining(["lib/consts.ts", "lib/writer.ts"]));
  });
  it("an indirect writer that only calls a shared audit helper", () => {
    const r = discover(base([["lib/indirect.ts", "await writeAuditEvent(buildEvent(x));"]]), AUDIT, NON_AUDIT);
    expect(r.touching).toContain("lib/indirect.ts");
  });
  it("a brand-new collection name is reported as unclassified", () => {
    const r = discover(base([["lib/newlog.ts", 'await db.collection("accessLog").add({ email });']]), AUDIT, NON_AUDIT);
    expect(r.unclassified).toEqual(["accessLog"]);
  });
  it("a writer that addresses an audit collection through a .doc() path string", () => {
    const r = discover(base([["lib/docpath.ts", 'await db.doc("admin_audit_logs/abc").set({ email });']]), AUDIT, NON_AUDIT);
    expect(r.touching).toContain("lib/docpath.ts");
  });
  it("a writer that builds a template-literal path to an audit subcollection", () => {
    const r = discover(base([["lib/tpl.ts", "await db.doc(`runs/${runId}/humanReviewHistory/${id}`).set({ comment });"]]), AUDIT, NON_AUDIT);
    expect(r.touching).toContain("lib/tpl.ts");
  });
  it("an unknown collection inside a .doc() path is reported as unclassified", () => {
    const r = discover(base([["lib/docnew.ts", "await db.doc(`accessLog/${id}`).set({ email });"]]), AUDIT, NON_AUDIT);
    expect(r.unclassified).toEqual(["accessLog"]);
  });
  it("a conditional collection argument is reported as dynamic", () => {
    const r = discover(base([["lib/cond.ts", 'await db.collection(flag ? "runs" : "verifications").add({});']]), AUDIT, NON_AUDIT);
    expect([...r.dynamic]).toEqual(['lib/cond.ts::flag ? "runs" : "verifications"']);
  });
  it("an importer of an audit path-building module is an indirect writer", () => {
    const r = discover(base([["scripts/new-seed.ts", 'import { plan } from "../lib/governance/adaptiveGovernanceSeedPlan"; for (const w of plan) await db.doc(w.path).set(w.data);']]), AUDIT, NON_AUDIT);
    expect(r.touching).toContain("scripts/new-seed.ts");
  });
  it("a modular-SDK reference to an audit collection is detected and an unknown one is unclassified", () => {
    const r = discover(base([["components/x.tsx", 'await addDoc(collection(db, "admin_audit_logs"), { email }); await setDoc(doc(db, "accessLog", id), {});']]), AUDIT, NON_AUDIT);
    expect(r.touching).toContain("components/x.tsx");
    expect(r.unclassified).toEqual(["accessLog"]);
  });
  it("a call-expression collection argument is reported as dynamic, not skipped", () => {
    const r = discover(base([["lib/call.ts", "await db.collection(nameFor(kind)).add({});"]]), AUDIT, NON_AUDIT);
    expect([...r.dynamic]).toEqual(["lib/call.ts::nameFor(kind)"]);
  });
  it("a root-level .doc(pathVariable) is reported as dynamic", () => {
    const r = discover(base([["lib/rootdoc.ts", "await adminDb!.doc(somePath).set({});"]]), AUDIT, NON_AUDIT);
    expect([...r.dynamic]).toEqual(["lib/rootdoc.ts::root.doc(somePath)"]);
  });
  it("a new dynamic collection(...) site is reported", () => {
    const r = discover(base([["lib/dyn.ts", "await db.collection(name).add({});"]]), AUDIT, NON_AUDIT);
    expect([...r.dynamic]).toEqual(["lib/dyn.ts::name"]);
  });
});

describe("every content class a writer can store is disclosed on the Privacy Policy", () => {
  const classes = [...new Set(Object.values(INVENTORY).flatMap((e) => e.content))].sort();
  it("the classes in use are exactly the disclosed classes", () => {
    expect(classes).toEqual((Object.keys(DISCLOSURE) as Content[]).sort());
  });
  it.each(Object.entries(DISCLOSURE))("%s is disclosed", (_k, phrase) => {
    expect(privacy).toContain(phrase);
  });
  it("audit records are stated to have no automatic expiry, and no audit collection has a TTL", () => {
    expect(privacy).toContain("Audit entries kept for governance and security have no automatic expiry date and are not removed by account deletion.");
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "firestore.indexes.json"), "utf8")) as { fieldOverrides?: Array<{ collectionGroup: string; ttl?: boolean }> };
    const ttl = (cfg.fieldOverrides ?? []).filter((f) => f.ttl).map((f) => f.collectionGroup);
    for (const c of AUDIT) expect([c, ttl.includes(c)]).toEqual([c, false]);
  });
});

/**
 * R6-F3: object keys that carry user content, an email address or a person's or workspace's name. Matched as exact keys
 * (word boundary + colon), not substrings, so ids and counts such as `emailCount` or `nameHash` are not flagged.
 * Followed: shorthand, quoted and computed keys; nested literals; arrays of literals; spreads and property values bound
 * to same-file object literals; same-file builder functions; call and assertion wrappers.
 * Fail closed (reported as unresolved) — only for these constructs: a TOP-LEVEL payload or spread that does not
 * resolve — directly, or for an identifier through a single unreassigned same-file `const` or `let` definition — to
 * object literals, a primitive literal or a call with a resolvable argument: parameters and their aliases (`const p = event`), member reads (`body.meta`, directly or
 * via a const), ternaries whose branches are all non-literal, identifier payloads whose name is declared more than once
 * (`const|let|var`) or reassigned with a plain `name = …` statement (destructuring reassignment and `for (name of …)`
 * rebinding are not detected), `var` declarations, and calls none of whose object-carrying arguments resolve (e.g.
 * `build(param)` or a call with no arguments). This is NOT complete fail-closed coverage; the limits below pass
 * silently.
 *
 * Known limits (documented; NOT fail-closed). No current audit write relies on any of them to hide an undeclared class.
 * Evidence: on 2026-12-02 every write returned by auditWrites() with an audit or unresolved destination in the
 * INVENTORY files of role writer or helper (121 writes) was checked, and every candidate for each limit was read by hand;
 * the guarded writes in L5, which auditWrites() does not see, were checked separately.
 *  L1. NESTED property values that are a parameter, member read, call result, later-mutated variable, non-literal array
 *      element, ternary or template (`{ details: build(c) }`, `{ details: body.meta }`, `{ details: ok ? {…} : null }`).
 *      Why missed: without type information they cannot be told apart from the scalar ids, statuses and timestamps that
 *      make up almost every audit field. Current use: none carrying content — the nested non-literal values in audit
 *      writes are ids, statuses, counts, revisions, timestamps, `reasons` (computed codes), `runQuestion:
 *      runQuestionSnapshot(…)` (key classified fullQuestion), `before/after: createUserSnapshot(…)` (declared
 *      billingSnapshot) and two technical error texts: `error: err.message` on failed_governance_audits and
 *      `failureReason` (an export renderer's `err.message`, from app/api/user/runs/[runId]/export/route.ts and
 *      app/api/workspaces/[workspaceId]/runs/[runId]/export/route.ts) on
 *      admin_audit_logs via lib/governance/auditLog.ts. Values under content KEYS (e.g. `byEmail: auth.email`) are not
 *      a limit: they are classified by their key.
 *  L2. Extra non-literal arguments of an audit-helper call that also has an object-literal argument: only the literal
 *      arguments are read. Current use: `lib/workspaces/workspaceReviewMutations.ts` (lines 342 and 461) calls
 *      `writeReportReviewAssignmentEvent(tx, runRef, { … }, reportReviewContext.runQuestion)` — the extra argument is the
 *      FULL research question. It is not missed content: that writer function (lib/workspaces/reportReviewAssignmentAudit.ts,
 *      role writer, declared fullQuestion) puts it as `runQuestion` in its own literal for `writeReportReviewWorkspaceAuditEvent`
 *      (lib/workspaces/reportReviewWorkspaceAudit.ts, declared fullQuestion), which writes it to workspaceMembershipEvents;
 *      the policy discloses "your full research question (in team workspace entries)". The other extra arguments are
 *      `tx`, `runRef` and timestamps. Failure mode: a future extra argument carrying an undeclared class would pass.
 *  R1. A TOP-LEVEL ternary mixing a literal and a variable (`ok ? { action } : event`, directly or via a const): only the
 *      literal branch is read; the variable branch is dropped. Current use: none (the only top-level ternary payload,
 *      lib/firestore/teamProjects.ts `data`, has literal branches only and writes to `projects`, non-audit).
 *  R2. Shadowing of a payload name by a parameter, destructuring or `catch` binding (`const p = {…}; function w(p) {
 *      tx.set(ref, p) }`): the declaration count sees only `const|let|var`, so the write resolves to the outer const.
 *      Current use: none (each audit payload name — auditEntry, statusDoc, eventDoc, auditEvent, patch,
 *      governanceEventDoc, payload — has a single const and no parameter, destructured or catch binding of that name).
 *  R3. Logical or nullish assignment (`let p = null; p ??= { comment }`, `||=`, `&&=`): not counted as reassignment, and
 *      the `null` initializer is accepted as a primitive, so a content key is hidden. Current use: none (no `??=`, `||=`
 *      or `&&=` in any inventoried writer or helper).
 *  R4. Mutation after construction with `Object.assign(p, …)`: keys added this way are not seen (only `p.key =` and
 *      `p["key"] =` are). Current use: none (the only Object.assign in a writer, app/api/governance/policy/route.ts
 *      `Object.assign(fields, family.fields)`, builds a validation-error response, not an audit payload).
 *  L3. Cross-module builders and wrappers (`tx.set(ref, buildX({ runId }))`, `sanitizeForFirestore({ … })`): only the
 *      call's literal and identifier arguments are read; fields the function adds itself are not seen, and when at
 *      least one argument resolves, other arguments that are member reads, ternaries or templates are dropped silently
 *      (`build({ action }, body.meta)` passes; `build(body.meta)` alone fails closed). Current use on audit writes:
 *      `sanitizeForFirestore` (adds nothing), `buildWorkspaceMembershipEventDocData` (returns `{ ...args }`) and
 *      `buildGovernanceAuditRow` (replaces the event's own `question` with its first 200 characters and adds a
 *      timestamp; its file declares excerpt200); the reviewed builder in REVIEWED_AUDIT_PAYLOADS is checked separately.
 *  L4. `Object.assign(…)` used as a payload is resolved through its arguments (their keys are read); keys added to its
 *      first argument elsewhere are not (see R4). Current use: none on an audit write.
 *  L5. Writes through `guardedResearchAdd` / `guardedResearchCreate` (lib/firestore/researchDeletionBarrier.ts, role
 *      reader) are not analysed by auditWrites(). Current use: 8 audit writes in lib/firestore/runs.ts (governanceEvents,
 *      humanReviewHistory, humanReviewAssignmentHistory, humanReviewPanelHistory). Their literal payloads hold ids,
 *      statuses, schema fields, counts, `reasons` (computed codes), `policyVersion` and `byEmail` (runs.ts declares
 *      email); their `entry` payloads are typed
 *      AdaptiveHumanReviewHistoryV1, AdaptiveHumanReviewAssignmentHistoryV1, AdaptivePanelFinalizationHistoryV1 and
 *      AdaptivePanelOverrideHistoryV1, whose fields are ids, statuses, revisions, counts, timestamps and booleans
 *      (`commentPresent`, `overrideJustificationPresent`) — no comment or question text.
 *  L6. A SPREAD (`{ ...p }`) of a name declared more than once or reassigned: spreads resolve to the first `= {…}`
 *      definition in the file, without the duplicate/reassignment check applied to identifier payloads. Current use:
 *      none on an audit write (the five such spreads in writer files are two HTTP responses in
 *      app/api/teams/adaptive-runs/[runId]/assignment/route.ts, return values in lib/firestore/teamProjects.ts and
 *      lib/firestore/workspaceMemberships.ts, and a path check in scripts/admin/set-system-admin-claim.ts).
 *  L7. A Firestore precondition argument (`tx.update(ref, data, { lastUpdateTime })`, `ref.update(data, { exists })`):
 *      the trailing precondition object is read as the payload and the data argument is not inspected (only a trailing
 *      `{ merge… }` option is skipped). Current use: six writes, all to non-audit collections — `projects`
 *      (lib/firestore/projects.ts `ref.update(args.data, { lastUpdateTime })`, lib/firestore/teamProjects.ts
 *      `tx.update(projectRef, data, { lastUpdateTime })`), `workspaces` and `workspaceMemberships`
 *      (lib/firestore/workspaceMemberships.ts, three `tx.update(…, { lastUpdateTime })` in the ownership transfer) and
 *      `runs` (lib/projects/normalizeRunProjectId.ts `.update({ projectId: null }, { lastUpdateTime })`).
 *  Scope: only INVENTORY files of role writer or helper are analysed. Files of role redactor or seed are not. Their
 *  current audit writes are all in lib/firestore/researchDeletion.ts: four `jobRef.set(…)` writes to runDeletionJobs
 *  (ids, state, step, timestamps, attempts, `reason` typed `"admin_delete" | "admin_purge"`, and `lastError`, technical
 *  error text cut to 300 characters) and two redaction updates that only null or mask fields (workspaceMembershipEvents
 *  `{ runQuestion: null, contentRedacted: true }`; admin_audit_logs free-text fields set to the redaction marker). The
 *  remaining redactor and seed files are e2e seed and cleanup scripts and a seed plan for synthetic data.
 *  Failure mode for L1–L7 and R1–R4: a future audit write using the pattern with an undeclared content key would pass
 *  this check. Remediation: a separate, type-aware audit-validation task (evidence file 89); not implemented in this PR.
 */
const CONTENT_KEYS = [
  // submitted content
  "question", "runQuestion", "questionText", "claim", "claimText", "text", "excerpt", "prompt", "answer",
  // free-text comments and justifications
  "comment", "comments", "conditions", "reason", "justification", "note", "notes", "staffNote",
  // email addresses
  "email", "userEmail", "actorEmail", "adminEmail", "byEmail", "targetEmail", "runOwnerEmail", "ownerEmail", "inviteeEmail", "inviterEmail", "memberEmail",
  // names and titles
  "name", "displayName", "userName", "actorName", "inviterName", "memberName", "workspaceName", "projectName", "title", "fileName",
] as const;

/** Top-level properties of an object literal's inner text: [key, value] with key null for a spread. */
function objectProps(inner: string): Array<{ key: string | null; value: string }> {
  return splitArgs(inner).map((part) => {
    if (part.startsWith("...")) return { key: null, value: part.slice(3).trim() };
    const m = part.match(/^(?:(["'])([^"']+)\1|\[\s*(["'`])([^"'`]+)\3\s*\]|([A-Za-z_$][\w$]*))\s*(:|\(|$)/);
    if (!m) return { key: "?", value: part };
    const key = m[2] ?? m[4] ?? m[5];
    if (m[6] === ":") return { key, value: part.slice(m[0].length).trim() };
    return { key, value: m[6] === "" ? key : part }; // shorthand `key`, or a method
  });
}
/**
 * Content keys stored by an object literal (`{...}` text), following nested literals and spreads of identifiers that
 * resolve to a same-file `const X = {...}`. Unresolvable spreads are reported as `...name`.
 */
function contentKeysIn(objText: string, c: string, depth = 0): string[] {
  if (depth > 4 || !objText.startsWith("{")) return [];
  const out: string[] = [];
  for (const { key, value } of objectProps(argsAt(objText, 0))) {
    if (key && (CONTENT_KEYS as readonly string[]).includes(key)) out.push(key);
    if (key === "?") out.push(`?${value.slice(0, 40)}`);
    if (value.startsWith("{")) out.push(...contentKeysIn(value, c, depth + 1));
    else if (value.startsWith("[")) for (const l of literalsIn(value.slice(1))) out.push(...contentKeysIn(l, c, depth + 1));
    else if (key !== null && /^[A-Za-z_$][\w$]*$/.test(value) && value !== key) {
      const bound = objectDefinition(c, value); // a property whose value is a same-file object: `{ details: extra }`
      if (bound) out.push(...contentKeysIn(bound, c, depth + 1));
    }
    if (key === null) {
      if (/^[A-Za-z_$][\w$]*$/.test(value)) {
        const def = objectDefinition(c, value);
        if (def) out.push(...contentKeysIn(def, c, depth + 1));
        else out.push(`...${value}`);
      } else {
        // `...(cond ? { a } : {})` and similar: every object literal inside the spread expression is inspected.
        const lits = literalsIn(value);
        if (lits.length === 0) out.push(`...${value}`);
        for (const l of lits) out.push(...contentKeysIn(l, c, depth + 1));
      }
    }
  }
  return out;
}
/** Top-level `{...}` literals inside an expression (balanced). */
function literalsIn(expr: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] !== "{") continue;
    const inner = argsAt(expr, i);
    out.push(`{${inner}}`);
    i += inner.length + 1;
  }
  return out;
}
/** The `{...}` bound by `const|let NAME (: Type)? = {` in the same file, balanced; null if none. */
function objectDefinition(c: string, name: string): string | null {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null; // only identifiers name a same-file definition
  const escaped = escapeRegExp(name);
  const m = new RegExp(`(?:const|let)\\s+${escaped}(?![\\w$])[^=;]*=\\s*\\{`).exec(c);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  return `{${argsAt(c, open)}}`;
}
/**
 * Helper calls (any argument may be the event) and direct Firestore writes. Direct writes are recognised by their receiver
 * (a transaction or batch, a `…Ref` variable, or a `.doc(…)`/`.collection(…)` chain) so that `Map.set`/`Set.add` calls are
 * not inspected. `appendPanelGovernanceEvent` is the panel module's in-file governanceEvents helper.
 */
const WRITE_CALL = /\b(writeAuditEvent|writeAuditLog|writeAdaptive\w*AdminAuditEvent|writeReportReviewWorkspaceAuditEvent|buildWorkspaceMembershipEventDocData|writeProjectEvent|writeTeamProjectEventSafely|appendPanelGovernanceEvent)\s*\(|(?:\b(?:tx|txn|transaction|batch|t|b)|\w*[Rr]ef|\))\.(set|add|create|update)\(/g;
/**
 * Every data argument of every write call in a file: helper calls (all args) and direct Firestore writes (.set/.add/
 * .create/.update; the data argument, i.e. the last object or identifier). Returns content keys found per call, and
 * identifiers whose object cannot be resolved in the file.
 */
function writeFindings(c: string): { hits: string[]; unresolved: string[] } {
  const hits: string[] = [];
  const unresolved: string[] = [];
  for (const m of c.matchAll(WRITE_CALL)) {
    const args = splitArgs(argsAt(c, m.index! + m[0].length - 1));
    const label = m[1] ?? `.${m[2]}`;
    // Helpers: their object-literal arguments (or the last argument when none is a literal). Direct writes: the data
    // argument, which is the last one (`tx.set(ref, data)`, `ref.set(data)`, `col.add(data)`; options objects come last
    // only as `{ merge: true }`, which holds no content key).
    const literals = args.filter((x) => x.startsWith("{"));
    const data = m[1] ? (literals.length > 0 ? literals : args.slice(-1)) : args.slice(-1);
    for (const a of data) {
      if (a.startsWith("{")) contentKeysIn(a, c).forEach((k) => hits.push(`${label}:${k}`));
      else if (/^[A-Za-z_$][\w$]*$/.test(a)) {
        const def = objectDefinition(c, a);
        if (def) contentKeysIn(def, c).forEach((k) => hits.push(`${label}:${k}`));
        else unresolved.push(`${label}(${a})`);
      }
    }
  }
  return { hits: [...new Set(hits)].sort(), unresolved: [...new Set(unresolved)].sort() };
}


/**
 * R8-F3 closeout: content-bearing writers. Every content key written to an AUDIT destination must map to a class the
 * writer declares. Keys map to the classes that can legitimately carry them; a key with no class (e.g. displayName) can
 * never be declared, so it always fails.
 */
const KEY_CLASSES: Record<string, Content[]> = {
  question: ["excerpt200", "fullQuestion"], runQuestion: ["excerpt200", "fullQuestion"], questionText: ["excerpt200", "fullQuestion"],
  claim: ["excerpt200"], claimText: ["excerpt200"], text: ["excerpt200", "fullQuestion"], excerpt: ["excerpt200"],
  prompt: ["fullQuestion"], answer: ["fullQuestion"],
  comment: ["comment"], comments: ["comment"], conditions: ["comment"], justification: ["comment"],
  reason: ["staffNote"], note: ["staffNote"], notes: ["staffNote"], staffNote: ["staffNote"],
  email: ["email"], userEmail: ["email"], actorEmail: ["email"], adminEmail: ["email"], byEmail: ["email"], targetEmail: ["email"],
  runOwnerEmail: ["email"], ownerEmail: ["email"], inviteeEmail: ["email"], inviterEmail: ["email"], memberEmail: ["email"],
  fileName: ["videoFileName"], projectName: ["projectName"], title: ["projectName"], name: ["projectName"],
  displayName: [], userName: [], actorName: [], inviterName: [], memberName: [], workspaceName: [],
};

/** Strips trailing TypeScript assertions (`as T`, `satisfies T`) and non-null `!`, balanced over generics. */
function stripAssertions(e: string): string {
  let x = e.trim();
  for (;;) {
    const m = x.match(/^([\s\S]*?)\s+(?:as|satisfies)\s+[A-Za-z_$][\w$.]*(?:<[^;]*>)?(?:\[\])?$/);
    if (m && m[1].trim() !== x) { x = m[1].trim(); continue; }
    if (x.endsWith("!")) { x = x.slice(0, -1).trim(); continue; }
    if (x.startsWith("(") && argsAt(x, 0).length === x.length - 2) { x = argsAt(x, 0).trim(); continue; }
    return x;
  }
}
/** The initializer expression bound by `const|let NAME (: T)? = <expr>;` in the same file (balanced), or null. */
function expressionDefinition(c: string, name: string): string | null {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
  const escaped = escapeRegExp(name);
  const m = new RegExp(`(?:const|let)\\s+${escaped}(?![\\w$])\\s*`).exec(c);
  if (!m) return null;
  // Skip a type annotation, balanced over {}, <>, () and [], up to the top-level `=` that is not `=>`/`==`.
  let i0 = m.index + m[0].length;
  if (c[i0] === ":") {
    let d = 0;
    for (i0 = i0 + 1; i0 < c.length; i0++) {
      const ch = c[i0];
      if ("{<([".includes(ch)) d++;
      else if ("}>)]".includes(ch) && !(ch === ">" && c[i0 - 1] === "=")) d--;
      else if (ch === "=" && d === 0 && c[i0 + 1] !== ">" && c[i0 + 1] !== "=") break;
      else if (ch === ";" && d === 0) return null;
    }
  }
  if (c[i0] !== "=" || c[i0 + 1] === "=" || c[i0 + 1] === ">") return null;
  let depth = 0;
  let quote: string | null = null;
  let start = i0 + 1;
  while (/\s/.test(c[start] ?? "")) start++;
  for (let i = start; i < c.length; i++) {
    const ch = c[i];
    if (quote) { if (ch === "\\") i++; else if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) { if (--depth < 0) return c.slice(start, i).trim(); }
    else if (ch === ";" && depth === 0) return c.slice(start, i).trim();
  }
  return null;
}
/** The expressions a same-file function returns: `const f = (…) => expr`, `=> { … return expr; … }`, `function f(…) { … }`. */
function functionReturns(c: string, name: string): string[] | null {
  let body: string | null = null;
  const init = expressionDefinition(c, name);
  if (init) {
    const arrow = init.match(/^(?:async\s+)?(?:\([^]*?\)|[A-Za-z_$][\w$]*)\s*(?::\s*[^=]+?)?\s*=>\s*/);
    if (!arrow) return null;
    body = init.slice(arrow[0].length).trim();
  } else {
    const fn = new RegExp(`function\\s+${escapeRegExp(name)}(?![\\w$])\\s*(?:<[^>]*>)?\\(`).exec(c);
    if (!fn) return null;
    const paramsOpen = fn.index + fn[0].length - 1;
    const afterParams = paramsOpen + argsAt(c, paramsOpen).length + 2;
    const braceAt = c.indexOf("{", afterParams);
    if (braceAt < 0) return null;
    body = `{${argsAt(c, braceAt)}}`;
  }
  if (!body.startsWith("{") || /^\{\s*[A-Za-z_$"'[.][^;]*?[:,}]/.test(body) && !/\breturn\b/.test(body)) return [body]; // expression body (incl. object literal)
  const out: string[] = [];
  for (const r of body.matchAll(/\breturn\s+/g)) {
    const start = r.index! + r[0].length;
    let depth = 0;
    let quote: string | null = null;
    for (let i = start; i < body.length; i++) {
      const ch = body[i];
      if (quote) { if (ch === "\\") i++; else if (ch === quote) quote = null; continue; }
      if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if ("([{".includes(ch)) depth++;
      else if (")]}".includes(ch)) { if (--depth < 0) { out.push(body.slice(start, i).trim()); break; } }
      else if (ch === ";" && depth === 0) { out.push(body.slice(start, i).trim()); break; }
    }
  }
  return out;
}
/** Parameter names of a same-file function, by position (destructured or rest parameters give ""). */
function functionParams(c: string, name: string): string[] {
  const init = expressionDefinition(c, name);
  let list: string | null = null;
  if (init) {
    const m = init.match(/^(?:async\s+)?\(/);
    if (m) list = argsAt(init, m[0].length - 1);
    else list = init.match(/^(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/)?.[1] ?? null;
  } else {
    const fn = new RegExp(`function\\s+${escapeRegExp(name)}(?![\\w$])\\s*(?:<[^>]*>)?\\(`).exec(c);
    if (fn) list = argsAt(c, fn.index + fn[0].length - 1);
  }
  if (list === null) return [];
  return splitArgs(list).map((p) => p.match(/^([A-Za-z_$][\w$]*)\s*[?:=]?/)?.[1] ?? "");
}
/** A primitive literal initializer (no object can flow through it). */
const PRIMITIVE_LITERAL = /^(?:"[^"]*"|'[^']*'|`[^`$]*`|-?\d[\d_.eE]*|true|false|null|undefined)$/;
/** A value expression that cannot carry an object: literals, member reads, comparisons and ternaries without objects. */
const isScalar = (e: string) => !e.includes("{") && !/[A-Za-z_$][\w$]*\s*\(/.test(e.replace(/\btypeof\s+/g, ""));
/**
 * Content keys carried by a payload expression: object literals (via contentKeysIn), identifiers bound in the same file,
 * call wrappers (every literal or identifier argument, e.g. `sanitizeForFirestore({ … })`), assertions and ternaries.
 * Anything else is reported in `unresolved` (fail closed).
 */
function payloadKeys(expr: string, c: string, depth = 0): { keys: string[]; unresolved: string[] } {
  const keys: string[] = [];
  const unresolved: string[] = [];
  const e = stripAssertions(expr);
  if (depth > 6) return { keys, unresolved: [e.slice(0, 50)] };
  const add = (r: { keys: string[]; unresolved: string[] }) => { keys.push(...r.keys); unresolved.push(...r.unresolved); };
  if (e.startsWith("{")) {
    for (const k of contentKeysIn(e, c)) {
      if (k.startsWith("...")) add(payloadKeys(k.slice(3), c, depth + 1));
      else if (k.startsWith("?")) unresolved.push(k);
      else keys.push(k);
    }
  } else if (/^[A-Za-z_$][\w$]*$/.test(e)) {
    const def = expressionDefinition(c, e);
    const esc0 = escapeRegExp(e);
    const declarations = [...c.matchAll(new RegExp(`(?:const|let|var)\\s+${esc0}(?![\\w$])`, "g"))].length;
    const reassigned = new RegExp(`(?<![\\w$.]|const\\s|let\\s|var\\s)${esc0}\\s*=(?![=>])`).test(c);
    if (def === null) unresolved.push(e);
    else if (declarations > 1 || reassigned) unresolved.push(`${e} (multiple definitions or reassigned)`);
    else if (PRIMITIVE_LITERAL.test(def)) {
      // a string, number, boolean, null or plain template: carries no object
    } else {
      // Anything else is resolved further: object literals, builders, wrappers; an alias of a parameter, a member
      // read or a ternary of identifiers ends in `unresolved` (fail closed).
      add(payloadKeys(def, c, depth + 1));
      // Keys added after construction: `name.key = …` / `name["key"] = …`.
      const esc = escapeRegExp(e);
      for (const a of c.matchAll(new RegExp(`(?<![\\w$.])${esc}(?:\\.([A-Za-z_$][\\w$]*)|\\[\\s*["'\`]([^"'\`]+)["'\`]\\s*\\])\\s*=(?![=>])`, "g"))) {
        const k = a[1] ?? a[2];
        if ((CONTENT_KEYS as readonly string[]).includes(k)) keys.push(k);
      }
    }
  } else if (/^[A-Za-z_$][\w$.]*\s*(?:<[^()]*>)?\s*\(/.test(e) && e.endsWith(")")) {
    const open = e.indexOf("(");
    if (argsAt(e, open).length === e.length - open - 2) {
      const callee = e.slice(0, open).replace(/<[^()]*>$/, "").trim();
      const returns = /^[A-Za-z_$][\w$]*$/.test(callee) ? functionReturns(c, callee) : null;
      if (returns && returns.length > 0) {
        // A same-file function: the payload is what it returns. Where the return forwards one of its parameters
        // (`({ version: 1, ...args })`), the argument passed at this call site is inspected in its place.
        const params = functionParams(c, callee);
        const callArgs = splitArgs(argsAt(e, open));
        for (const r of returns) {
          const inner = payloadKeys(r, c, depth + 1);
          keys.push(...inner.keys);
          for (const u of inner.unresolved) {
            const i = params.indexOf(u);
            if (i >= 0 && callArgs[i] !== undefined) add(payloadKeys(callArgs[i], c, depth + 1));
            else unresolved.push(u);
          }
        }
      } else {
        // A wrapper defined elsewhere (sanitizeForFirestore, builders): every object-carrying argument is the payload.
        const args = splitArgs(argsAt(e, open)).filter((a) => !isScalar(stripAssertions(a)) || /^[A-Za-z_$][\w$]*$/.test(stripAssertions(a)));
        if (args.length === 0) unresolved.push(e.slice(0, 60));
        for (const a of args) add(payloadKeys(a, c, depth + 1));
      }
    } else unresolved.push(e.slice(0, 60));
  } else if (/\?[\s\S]*:/.test(e) && literalsIn(e).length > 0) {
    for (const l of literalsIn(e)) add(payloadKeys(l, c, depth + 1));
  } else if (/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/.test(e)) {
    unresolved.push(e); // member access (built.payload): its shape is outside this file's literals
  } else {
    unresolved.push(e.slice(0, 50));
  }
  return { keys, unresolved };
}

const AUDIT_HELPER_CALL = /\b(writeAuditEvent|writeAuditLog|writeGuardedGovernanceAuditRow|writeAdaptive\w*AdminAuditEvent|writeReportReviewWorkspaceAuditEvent|writeReportReviewAssignmentEvent|buildWorkspaceMembershipEventDocData|writeProjectEvent|writeTeamProjectEventSafely|appendPanelGovernanceEvent)\s*\(/g;
/** Where a Firestore write goes: "audit", "other" (a classified non-audit collection) or "unresolved". */
function writeTarget(text: string, c: string, aliases: string[], depth = 0): "audit" | "other" | "unresolved" {
  const auditName = new RegExp([...AUDIT].map((n) => `["'\`/]${escapeRegExp(n)}(?=["'\`/])`).concat(aliases.map((a) => `\\b${escapeRegExp(a)}\\b`)).join("|"));
  if (auditName.test(text)) return "audit";
  const otherName = new RegExp([...NON_AUDIT].map((n) => `["'\`/]${escapeRegExp(n)}(?=["'\`/])`).join("|"));
  if (otherName.test(text)) return "other";
  const id = text.trim().match(/^([A-Za-z_$][\w$]*)!?$/);
  if (id && depth < 4) {
    const def = expressionDefinition(c, id[1]);
    if (def) return writeTarget(def, c, aliases, depth + 1);
  }
  return "unresolved";
}
const DIRECT_WRITE = /\.(set|add|create|update)\(|(?<![.\w$])(setDoc|addDoc|updateDoc)\(/g;
const NOT_FIRESTORE = /^new (Map|Set|WeakMap|WeakSet|URLSearchParams|Headers)\b|^\[\]$|^new Array\b/;
const TX_NAME = /^(tx|txn|trx|transaction|t|batch|b|wb|writeBatch)$/;
interface AuditWrite { site: string; target: "audit" | "other" | "unresolved"; keys: string[]; unresolved: string[] }
/** Exactly the helper names in AUDIT_HELPER_CALL (`\b(a|b|…)\s*\(` → `^(a|b|…)$`). */
const HELPER_NAME = new RegExp(`^${AUDIT_HELPER_CALL.source.slice(2, AUDIT_HELPER_CALL.source.lastIndexOf("\\s*\\("))}$`);
/** Local names under which a file imports an audit helper (`import { writeTeamProjectEventSafely as writeSafely }`). */
function helperAliases(c: string): string[] {
  const out: string[] = [];
  for (const m of c.matchAll(/import\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*from/g)) {
    for (const spec of m[1].split(",")) {
      const a = spec.trim().match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (a && HELPER_NAME.test(a[1])) out.push(a[2]);
    }
  }
  return out;
}
/** The receiver expression a `.method(` call is made on: scanned backwards over a member/call chain (balanced). */
function receiverBefore(c: string, dotIndex: number): string {
  let i = dotIndex - 1;
  for (;;) {
    while (i >= 0 && /\s/.test(c[i])) i--;
    if (c[i] === "!") i--;
    if (c[i] === ")" || c[i] === "]") {
      const close = c[i];
      const open = close === ")" ? "(" : "[";
      let d = 0;
      for (; i >= 0; i--) { if (c[i] === close) d++; else if (c[i] === open && --d === 0) break; }
      i--;
      continue; // e.g. `.doc(x)` — keep scanning for the identifier before the call
    }
    const id = c.slice(0, i + 1).match(/[A-Za-z_$][\w$]*$/);
    if (!id) break;
    i -= id[0].length;
    while (i >= 0 && /\s/.test(c[i])) i--;
    if (c[i] === "." || (c[i] === "?" && c[i + 1] === ".")) { i -= c[i] === "?" ? 1 : 1; if (c[i] === "?") i--; continue; }
    break;
  }
  return c.slice(i + 1, dotIndex).trim();
}
/**
 * Every write in a file. Audit-helper calls (including aliased imports) have an audit target. Direct writes
 * (`.set/.add/.create/.update`, and modular `setDoc/addDoc/updateDoc`) resolve their target from the reference; a
 * receiver that is not provably a Map/Set and not provably Firestore gives an "unresolved" target, which fails when the
 * payload carries content or cannot be resolved (fail closed).
 */
function auditWrites(c: string, aliases: string[]): AuditWrite[] {
  const out: AuditWrite[] = [];
  const line = (i: number) => c.slice(0, i).split("\n").length;
  const localHelpers = helperAliases(c);
  const helperCall = new RegExp(localHelpers.length ? `${AUDIT_HELPER_CALL.source}|\\b(${localHelpers.map(escapeRegExp).join("|")})\\s*\\(` : AUDIT_HELPER_CALL.source, "g");
  for (const m of c.matchAll(helperCall)) {
    if (/function\s*$/.test(c.slice(Math.max(0, m.index! - 20), m.index!))) continue; // the helper's own declaration
    const args = splitArgs(argsAt(c, m.index! + m[0].length - 1));
    const lits = args.filter((a) => stripAssertions(a).startsWith("{"));
    const data = lits.length > 0 ? lits : args.slice(-1);
    const keys: string[] = [];
    const unresolved: string[] = [];
    for (const d of data) { const r = payloadKeys(d, c); keys.push(...r.keys); unresolved.push(...r.unresolved); }
    out.push({ site: `${m[1] ?? m[2]}@${line(m.index!)}`, target: "audit", keys: [...new Set(keys)].sort(), unresolved });
  }
  for (const m of c.matchAll(DIRECT_WRITE)) {
    const args = splitArgs(argsAt(c, m.index! + m[0].length - 1));
    if (args.length === 0) continue;
    let refText: string;
    let data: string;
    if (m[2]) {
      // Modular SDK: setDoc(ref, data), addDoc(colRef, data), updateDoc(ref, data).
      if (args.length < 2) continue;
      refText = args[0];
      data = args[1];
    } else {
      const recv = receiverBefore(c, m.index!);
      const recvId = recv.match(/^([A-Za-z_$][\w$]*)!?$/)?.[1];
      const recvDef = recvId ? expressionDefinition(c, recvId) : null;
      const typedAs = (re: string) => recvId !== undefined && new RegExp(`(?<![\\w$.])${escapeRegExp(recvId)}\\??\\s*:\\s*(?:${re})`).test(c);
      if (recvDef && NOT_FIRESTORE.test(recvDef)) continue;
      if (/(?:^|[^\w$])new (Map|Set)\b/.test(recv) || typedAs("(?:Readonly)?(?:Map|Set|WeakMap|WeakSet|URLSearchParams|Headers)\\b")) continue;
      if (/\b(searchParams|headers|cookies)$/.test(recv)) continue; // web platform objects, not Firestore
      const isTx = (recvId !== undefined && TX_NAME.test(recvId)) || typedAs("FirebaseFirestore\\.(?:Transaction|WriteBatch)|Transaction|WriteBatch") || /\.(batch|runTransaction)\b/.test(recvDef ?? "");
      if (isTx) {
        if (args.length < 2) continue;
        refText = args[0];
        data = args[args.length - 1];
        if (args.length >= 3 && /^\{\s*merge(Fields)?:/.test(data)) data = args[args.length - 2];
      } else {
        refText = recv;
        data = args[args.length - 1];
        if (args.length >= 2 && /^\{\s*merge(Fields)?:/.test(data)) data = args[args.length - 2];
      }
    }
    const target = writeTarget(refText, c, aliases);
    const r = payloadKeys(data, c);
    out.push({ site: `${m[2] ?? "." + m[1]}@${line(m.index!)}`, target, keys: [...new Set(r.keys)].sort(), unresolved: r.unresolved });
  }
  return out;
}

/**
 * Audit writes whose payload is not resolvable in the writer's own file. Each is narrowly reviewed:
 *  - "forwards": the payload is the named helper's own parameter. Every call site of that helper, including calls
 *    through an aliased import (`import { X as Y }`, see helperAliases), is analysed as an audit-helper call in its
 *    caller's file, so the payload is checked there against the caller's classes.
 *  - "builder": the payload is returned by a function in another module; its returned keys are checked here against
 *    the WRITER's declared classes.
 *  - "nonAudit": the write's destination is a classified non-audit collection the target resolver cannot name.
 */
const REVIEWED_AUDIT_PAYLOADS: Record<string, { forwards?: string; builder?: { file: string; fn: string }; nonAudit?: string; evidence: RegExp }> = {
  "lib/governance/auditLog.ts::.add(event)": { forwards: "writeAuditEvent", evidence: /export async function writeAuditEvent\(event: /},
  "lib/governance/governanceAuditRow.ts::.create(event)": { forwards: "writeGuardedGovernanceAuditRow", evidence: /tx\.create\([^;]*buildGovernanceAuditRow\(event\)\)/ },
  "lib/admin/auditLog.ts::.add(entry)": { forwards: "writeAuditLog", evidence: /export async function writeAuditLog\(entry: / },
  "lib/workspaces/workspaceReviewPanelMutations.ts::.set(event)": { forwards: "appendPanelGovernanceEvent", evidence: /tx\.set\(runRef\.collection\("governanceEvents"\)\.doc\(\), event\);/ },
  "lib/workspaces/reportReviewWorkspaceAudit.ts::buildWorkspaceMembershipEventDocData(event)": { forwards: "writeReportReviewWorkspaceAuditEvent", evidence: /buildWorkspaceMembershipEventDocData\(\{ \.\.\.event, at \}\)/ },
  "lib/workspaces/reportReviewWorkspaceAudit.ts::.create(event)": { forwards: "writeReportReviewWorkspaceAuditEvent", evidence: /buildWorkspaceMembershipEventDocData\(\{ \.\.\.event, at \}\)/ },
  "lib/workspaces/reportReviewAssignmentAudit.ts::.create(args)": { forwards: "writeReportReviewAssignmentEvent", evidence: /tx\.create\(runRef\.collection\(REPORT_REVIEW_EVENTS_COLLECTION\)\.doc\(\), \{ version: 1, type: "report_review_assignment_changed", \.\.\.args \}\);/ },
  "lib/projects/writeTeamProjectEventSafely.ts::writeProjectEvent(args)": { forwards: "writeTeamProjectEventSafely", evidence: /await writeProjectEvent\(args\);/ },
  "scripts/admin/set-system-admin-claim.ts::.create(record)": {
    builder: { file: "lib/admin/systemAdminClaimSafety.ts", fn: "buildClaimAuditRecord" },
    evidence: /createAuditRow: async \(auditRowId, record\) => \{\s*const r = await db\.collection\(AUDIT_COLLECTION\)\.doc\(auditRowId\)\.create\(record\);/,
  },
  "lib/firestore/teamRunSnapshots.ts::.create(displayCopy.record)": { nonAudit: "adaptiveDisplayResults (via adaptiveDisplayResultsRef)", evidence: /displayCopy = \{ ref: adaptiveDisplayResultsRef\(adminDb!, newRunId\), record: [\s\S]*?if \(displayCopy\) tx\.create\(displayCopy\.ref, displayCopy\.record\);/ },
  "lib/governance/governancePolicyStore.ts::.set(getDefaultGovernancePolicy())": { nonAudit: "appConfig/governancePolicy (GOVERNANCE_POLICY_DOC_PATH)", evidence: /const ref = db\.collection\(GOVERNANCE_POLICY_DOC_PATH\.collection\)\.doc\(GOVERNANCE_POLICY_DOC_PATH\.docId\);/ },
  "lib/governance/governancePolicyStore.ts::.set(legacyNext)": { nonAudit: "appConfig/governancePolicy (GOVERNANCE_POLICY_DOC_PATH)", evidence: /const ref = db\.collection\(GOVERNANCE_POLICY_DOC_PATH\.collection\)\.doc\(GOVERNANCE_POLICY_DOC_PATH\.docId\);/ },
};
const siteId = (file: string, w: AuditWrite, u: string) => `${file}::${w.site.replace(/@\d+$/, "")}(${u})`;
/** Undeclared content keys and unreviewed unresolved payloads in one file's audit writes (pure; unit-tested below). */
function auditViolations(file: string, c: string, declared: Content[], aliases: string[], reviewed: Record<string, unknown>) {
  const undeclared: string[] = [];
  const unreviewed: string[] = [];
  for (const w of auditWrites(c, aliases)) {
    if (w.target === "other") continue;
    if (w.target === "unresolved" && w.keys.length === 0 && w.unresolved.length === 0) continue;
    for (const k of w.keys) {
      if (!(KEY_CLASSES[k] ?? []).some((cl) => declared.includes(cl))) undeclared.push(`${file}::${w.site}:${k}${w.target === "unresolved" ? " (destination unresolved)" : ""}`);
    }
    for (const u of w.unresolved) if (!(siteId(file, w, u) in reviewed)) unreviewed.push(siteId(file, w, u));
  }
  return { undeclared, unreviewed };
}

/** Writes in content-free files whose data has a content key but targets a non-audit collection. Reviewed. */
const REVIEWED_NON_AUDIT_HITS: Record<string, { reason: string; evidence: RegExp }> = {
  "lib/firestore/workspaceMemberships.ts::.create:name": {
    reason: "the workspace document itself (workspaces, non-audit) carries the workspace name",
    evidence: /const workspaceRef = adminDb\.collection\("workspaces"\)\.doc\(\);[\s\S]*tx\.create\(workspaceRef, workspace\);/,
  },
};
/** Writes whose data is not an in-file object literal. Each was reviewed and its target or builder pinned. */
const REVIEWED_UNRESOLVED: Record<string, { reason: string; evidence: RegExp }> = {
  "lib/workspaces/workspaceReviewMutations.ts::.set(nextAssignment)": {
    reason: "humanReviewAssignment/current (non-audit), built by the assignment builders",
    evidence: /const assignmentRef = runRef\.collection\("humanReviewAssignment"\)\.doc\("current"\);[\s\S]*tx\.set\(assignmentRef, nextAssignment\);/,
  },
  "lib/workspaces/workspaceReviewPanelMutations.ts::.set(event)": {
    reason: "body of appendPanelGovernanceEvent; every caller passes a literal that is inspected through WRITE_CALL",
    evidence: /function appendPanelGovernanceEvent\([\s\S]*?tx\.set\(runRef\.collection\("governanceEvents"\)\.doc\(\), event\);/,
  },
  "lib/workspaces/workspaceReviewPanelMutations.ts::.set(nextPanel)": {
    reason: "humanReviewPanel/current (non-audit)",
    evidence: /tx\.set\(runRef\.collection\("humanReviewPanel"\)\.doc\("current"\), nextPanel\);/,
  },
  "lib/workspaces/workspaceReviewPanelMutations.ts::.set(finalizedPanel)": {
    reason: "humanReviewPanel/current (non-audit)",
    evidence: /const panelRef = runRef\.collection\("humanReviewPanel"\)\.doc\("current"\);[\s\S]*tx\.set\(panelRef, finalizedPanel\);/,
  },
  "lib/workspaces/workspaceReviewPanelMutations.ts::.set(overriddenPanel)": {
    reason: "humanReviewPanel/current (non-audit)",
    evidence: /const panelRef = runRef\.collection\("humanReviewPanel"\)\.doc\("current"\);[\s\S]*tx\.set\(panelRef, overriddenPanel\);/,
  },
  "lib/workspaces/workspaceReviewPanelMutations.ts::.set(nextVote)": {
    reason: "humanReviewVotes (non-audit; the vote and its comment are review records, disclosed as stored content)",
    evidence: /const voteRef = runRef\.collection\("humanReviewVotes"\)\.doc\([\s\S]*tx\.set\(voteRef, nextVote\);/,
  },
  "lib/projects/writeTeamProjectEventSafely.ts::writeProjectEvent(args)": {
    reason: "forwarder; projectEvents.ts writes a fixed field list (pinned below)",
    evidence: /await writeProjectEvent\(args\);/,
  },
};

describe("the content-key parser and write finder (R6-F3/R7-F3 synthetic negatives and controls)", () => {
  const keys = (obj: string, file = "") => contentKeysIn(obj, file);
  it.each([
    ["key: value", "{ action: 'x', email: user.email }", ["email"]],
    ["shorthand", "{ action, email }", ["email"]],
    ["shorthand last", "{ uid,\n  displayName\n}", ["displayName"]],
    ["double-quoted key", '{ "email": e }', ["email"]],
    ["single-quoted key", "{ 'workspaceName': n }", ["workspaceName"]],
    ["computed key", '{ ["comment"]: c }', ["comment"]],
    ["nested object", "{ actor: { actorEmail: a } }", ["actorEmail"]],
    ["conditional spread", "{ id, ...(c ? { title: t } : {}) }", ["title"]],
    ["spread of a same-file const", "{ id, ...extra }", ["justification"], "const extra = { justification: j };"],
    ["unresolvable spread", "{ id, ...fromElsewhere }", ["...fromElsewhere"]],
    ["name", "{ id, name: project.name }", ["name"]],
    ["question", "{ question }", ["question"]],
  ])("flags %s", (_label, obj, want, ...file) => {
    // Rest parameter: a fourth named parameter would make Jest treat it as a `done` callback.
    expect(keys(obj as string, (file[0] as string | undefined) ?? "")).toEqual(want);
  });
  it.each([
    "{ emailCount: 2, nameHash: h, titleLength: 4 }",
    "{ uid, workspaceId, runId, action: 'member.removed' }",
    "{ hasEmail: true, isNamed: false, at: Timestamp.now() }",
    "{ user: { id } }",
    "{ kind: c ? 'a' : 'b', commentPresent: true }",
    "{ status: x.email ? 1 : 2 }",
  ])("does not flag content-free metadata: %s", (obj) => {
    expect(keys(obj)).toEqual([]);
  });
  it("finds direct Firestore writes and helper calls, and ignores Map.set / Set.add", () => {
    const src = [
      "tx.set(runRef.collection('governanceEvents').doc(), { action, email });",
      "await eventRef.create({ \"displayName\": d });",
      "await db.collection('x').doc(id).update({ ['title']: t });",
      "batch.set(ref, built);",
      "cache.set(id, { reason: 'chain_too_deep' });",
      "seen.add(key);",
      "writeProjectEvent({ eventType, projectName });",
      "appendPanelGovernanceEvent(tx, runRef, { action, comment });",
    ].join("\n");
    expect(writeFindings(src)).toEqual({
      hits: [".create:displayName", ".set:email", ".update:title", "appendPanelGovernanceEvent:comment", "writeProjectEvent:projectName"].sort(),
      unresolved: [".set(built)"],
    });
  });
  it("escapeRegExp escapes every metacharacter, including backslash", () => {
    const raw = "a.b*c+d?e^f$g{h}i(j)k|l[m]n\\o";
    expect(new RegExp(`^${escapeRegExp(raw)}$`).test(raw)).toBe(true);
    expect(new RegExp(`^${escapeRegExp("a\\")}$`).test("a\\")).toBe(true);
  });
  it("resolves identifiers containing $ exactly, and never builds a pattern from a non-identifier", () => {
    expect(writeFindings("const $ev = { action, email };\nconst $evOther = { action };\nawait writeAuditEvent($ev);").hits).toEqual(["writeAuditEvent:email"]);
    expect(writeFindings("const ev$ = { action };\nconst ev = { action, email };\nawait writeAuditEvent(ev$);").hits).toEqual([]);
    expect(objectDefinition("const a = { email };", "a.b|.*")).toBeNull();
  });
  it("resolves a named event to its same-file definition, including a type annotation", () => {
    expect(writeFindings("const ev: AuditEvent = { action, userEmail };\nawait writeAuditEvent(ev);").hits).toEqual(["writeAuditEvent:userEmail"]);
  });
});

describe("content-bearing writers: every content key written to an audit destination is a declared class (R8-F3 closeout)", () => {
  const writers = Object.entries(INVENTORY).filter(([, e]) => e.role === "writer" || e.role === "helper");
  it("no writer or helper writes an undeclared content key, or an unreviewed unresolvable payload, to an audit destination", () => {
    expect(writers.length).toBeGreaterThan(50);
    const undeclared: string[] = [];
    const unreviewed: string[] = [];
    for (const [f, e] of writers) {
      const r = auditViolations(f, REPO.get(f)!, e.content, found.aliases, REVIEWED_AUDIT_PAYLOADS);
      undeclared.push(...r.undeclared);
      unreviewed.push(...r.unreviewed);
    }
    expect(undeclared).toEqual([]);
    expect(unreviewed).toEqual([]);
  });
  it.each(Object.entries(REVIEWED_AUDIT_PAYLOADS))("reviewed payload %s is still as reviewed and still needed", (site, r) => {
    const file = site.split("::")[0];
    expect(REPO.get(file)).toMatch(r.evidence);
    if (r.forwards) expect(AUDIT_HELPER_CALL.source).toContain(r.forwards);
    if (r.builder) {
      const returns = functionReturns(REPO.get(r.builder.file)!, r.builder.fn);
      expect(returns && returns.length).toBeTruthy();
      const keys = returns!.flatMap((x) => payloadKeys(x, REPO.get(r.builder!.file)!).keys);
      const declared = INVENTORY[file].content;
      expect(keys.filter((k) => !(KEY_CLASSES[k] ?? []).some((cl) => declared.includes(cl)))).toEqual([]);
      expect(keys.length).toBeGreaterThan(0);
    }
    // Not stale: the site still produces exactly this unresolved payload.
    const ids = auditWrites(REPO.get(file)!, found.aliases).flatMap((w) => w.unresolved.map((u) => siteId(file, w, u)));
    expect(ids).toContain(site);
  });
  it("A: the governance policy writer stores email and the full comment, pinned to its auditEvents write", () => {
    expect(INVENTORY["lib/governance/governancePolicyStore.ts"].content).toEqual(["email", "comment"]);
    const c = REPO.get("lib/governance/governancePolicyStore.ts")!;
    const w = auditWrites(c, found.aliases).find((x) => x.target === "audit" && x.keys.includes("comment"));
    expect(w).toBeDefined();
    expect(w!.keys).toEqual(expect.arrayContaining(["byEmail", "comment"]));
    expect(c).toMatch(/txn\.set\(\s*ref\.collection\("auditEvents"\)\.doc\(\),\s*sanitizeForFirestore\(\{[\s\S]*?byEmail: email,[\s\S]*?\bcomment,[\s\S]*?\}\) as DocumentData/);
    expect(privacy).toContain("policy comments in full");
  });
  it("B: removing comment from that writer's declared classes fails", () => {
    const f = "lib/governance/governancePolicyStore.ts";
    expect(auditViolations(f, REPO.get(f)!, ["email"], found.aliases, REVIEWED_AUDIT_PAYLOADS).undeclared).toEqual([expect.stringMatching(/::\.set@\d+:comment$/)]);
  });
  it("C: an undeclared content key in another classified writer fails", () => {
    const f = "app/api/governance/review/route.ts";
    const mutated = REPO.get(f)! + '\nawait writeAuditEvent({ action: "x", byUid: uid, displayName: user.displayName });\n';
    expect(auditViolations(f, mutated, INVENTORY[f].content, found.aliases, REVIEWED_AUDIT_PAYLOADS).undeclared).toEqual([expect.stringMatching(/writeAuditEvent@\d+:displayName$/)]);
  });
  it.each([
    ["cast + call wrapper", 'txn.set(ref.collection("auditEvents").doc(), sanitizeForFirestore({ action, comment }) as DocumentData);', ["comment"]],
    ["double cast", 'tx.create(db.collection("auditEvents").doc(), ({ action, "comment": c } as unknown) as DocumentData);', ["comment"]],
    ["satisfies", 'tx.create(db.collection("governanceEvents").doc(), { action, comment: c } satisfies Ev);', ["comment"]],
    ["nested wrappers", 'tx.set(db.collection("auditEvents").doc(), clean(sanitizeForFirestore({ ["comment"]: c })));', ["comment"]],
    ["spread of a local const", 'const extra = { justification: j };\ntx.set(db.collection("auditEvents").doc(), { action, ...extra });', ["justification"]],
    ["local builder function", 'const ev = (c: string) => ({ action, comment: c });\ntx.set(db.collection("auditEvents").doc(), ev(x));', ["comment"]],
    ["builder forwarding its parameter", 'function ev(a: A) { return { version: 1, ...a }; }\ntx.create(db.collection("reportReviewEvents").doc(), ev({ comment: c }));', ["comment"]],
    ["ref variable", 'const evRef = db.collection("auditEvents").doc();\nawait evRef.set(sanitizeForFirestore({ comment }));', ["comment"]],
    ["helper call", "await writeAuditEvent(sanitizeForFirestore({ action, comment }) as AuditEvent);", ["comment"]],
  ])("D: %s cannot bypass the check", (_label, src, want) => {
    const r = auditViolations("synthetic.ts", src as string, [], found.aliases, {});
    expect(r.undeclared.map((x) => x.split(":").pop())).toEqual(want);
  });
  it.each([
    ["statement prefix: if", 'if (ok) tx.set(db.collection("auditEvents").doc(), { action, comment });', ["comment"]],
    ["statement prefix: void arrow", 'await run((tx) => void tx.set(db.collection("auditEvents").doc(), { comment }));', ["comment"]],
    ["statement prefix: &&", 'ok && tx.create(db.collection("governanceEvents").doc(), { comment });', ["comment"]],
    ["untyped transaction alias", 'db.runTransaction(async (trx) => { trx.set(db.collection("auditEvents").doc(), { comment }); });', ["comment"]],
    ["unknown receiver", "r().set({ action, comment });", ["comment"]],
    ["property bound to a local object", 'const extra = { comment: c };\ntx.set(db.collection("auditEvents").doc(), { action, details: extra });', ["comment"]],
    ["array of objects", 'tx.set(db.collection("auditEvents").doc(), { action, items: [{ comment: c }] });', ["comment"]],
    ["modular setDoc", 'await setDoc(doc(db, "auditEvents", id), { action, comment });', ["comment"]],
    ["aliased helper import", 'import { writeTeamProjectEventSafely as writeSafely } from "@/lib/projects/writeTeamProjectEventSafely";\nawait writeSafely({ eventType, comment: c });', ["comment"]],
  ])("D (review R8 closeout F2/F3): %s cannot bypass the check", (_label, src, want) => {
    const r = auditViolations("synthetic.ts", src as string, [], found.aliases, {});
    expect(r.undeclared.map((x) => x.replace(/ \(destination unresolved\)$/, "").split(":").pop())).toEqual(want);
  });
  it("aliased helper imports are resolved alongside a default import", () => {
    expect(helperAliases('import def, { writeAuditEvent as w } from "@/lib/governance/auditLog";')).toEqual(["w"]);
    expect(auditViolations("synthetic.ts", 'import def, { writeAuditEvent as w } from "x";\nawait w({ action, comment });', [], found.aliases, {}).undeclared).toEqual([expect.stringMatching(/w@\d+:comment$/)]);
  });
  it("aliased helper imports are resolved in the real routes that use them", () => {
    const f = "app/api/workspaces/[workspaceId]/projects/[projectId]/archive/route.ts";
    expect(helperAliases(REPO.get(f)!)).toEqual(["writeSafely"]);
    expect(auditWrites(REPO.get(f)!, found.aliases).some((w) => w.site.startsWith("writeSafely@"))).toBe(true);
  });
  it.each([
    ["alias of a parameter", "function w(event: E) { const payload = event; tx.set(db.collection(\"auditEvents\").doc(), payload); }", "(event)"],
    ["member read through a const", "const payload = body.meta;\ntx.set(db.collection(\"auditEvents\").doc(), payload);", "body.meta"],
    ["ternary of identifiers", "const payload = ok ? a : b;\ntx.set(db.collection(\"auditEvents\").doc(), payload);", ""],
    ["name declared twice", "const payload = { action };\nfunction g() { const payload = { comment }; tx.set(db.collection(\"auditEvents\").doc(), payload); }", "payload (multiple definitions or reassigned)"],
    ["reassigned let", "let payload = { action };\npayload = { comment };\ntx.set(db.collection(\"auditEvents\").doc(), payload);", "payload (multiple definitions or reassigned)"],
  ])("D (final review F1): top-level %s fails closed", (_label, src, want) => {
    const r = auditViolations("synthetic.ts", src as string, [], found.aliases, {});
    expect(r.undeclared).toEqual([]);
    expect(r.unreviewed.length).toBeGreaterThan(0);
    if (want) expect(r.unreviewed.join("|")).toContain(want as string);
  });
  it("a primitive literal const is not a payload problem", () => {
    expect(auditViolations("synthetic.ts", 'const payload = "x";\ntx.set(db.collection("auditEvents").doc(), { action, kind: payload });', [], found.aliases, {})).toEqual({ undeclared: [], unreviewed: [] });
  });
  it("D: an unresolvable audit payload fails closed unless reviewed", () => {
    const src = 'tx.set(db.collection("auditEvents").doc(), makeEventElsewhere);';
    expect(auditViolations("synthetic.ts", src, [], found.aliases, {}).unreviewed).toEqual(["synthetic.ts::.set(makeEventElsewhere)"]);
  });
  it("E: content-free writers stay content-free", () => {
    const free = writers.filter(([, e]) => e.content.length === 0);
    expect(free.length).toBeGreaterThan(30);
    for (const [f] of free) expect([f, auditViolations(f, REPO.get(f)!, [], found.aliases, REVIEWED_AUDIT_PAYLOADS)]).toEqual([f, { undeclared: [], unreviewed: [] }]);
  });
  it.each([
    ["non-audit collection", 'tx.set(db.collection("humanReviewVotes").doc(id), { comment, conditions });'],
    ["Map.set", "const cache = new Map<string, unknown>();\ncache.set(id, { reason: 'chain_too_deep', comment: 'x' });"],
    ["Set.add", "const seen = new Set<string>();\nseen.add(comment);"],
    ["metadata names", 'tx.set(db.collection("auditEvents").doc(), { commentPresent: true, emailCount: 2, nameHash: h, titleLength: 3 });'],
    ["scalar values only", 'const owner = typeof d.userEmail === "string" ? "x" : "";\ntx.set(db.collection("auditEvents").doc(), { action, byUid });'],
  ])("F: %s does not produce a false positive", (_label, src) => {
    expect(auditViolations("synthetic.ts", src as string, [], found.aliases, {})).toEqual({ undeclared: [], unreviewed: [] });
  });
});

describe("classification matches the code", () => {
  const withContent = Object.entries(INVENTORY).flatMap(([f, e]) => e.content.map((c) => [f, c] as const));
  it.each(withContent)("%s stores %s", (file, c) => {
    // A writer that persists a record built in another module shows the evidence in that builder (BUILT_BY).
    expect([REPO.get(file), BUILT_BY[file] ? REPO.get(BUILT_BY[file]) : ""].join("\n")).toMatch(EVIDENCE[c]);
  });
  it("the shared helpers cap the submitted question at 200 characters", () => {
    expect(REPO.get("lib/governance/auditLog.ts")).toMatch(/event\.question\.trim\(\)\.substring\(0, 200\)/);
    expect(REPO.get("lib/governance/governanceAuditRow.ts")).toMatch(/event\.question\.trim\(\)\.substring\(0, 200\)/);
  });
  it("workspace audit rows keep the full question (no truncation in the snapshot)", () => {
    expect(REPO.get("lib/workspaces/reportReviewWorkspaceAudit.ts")).toMatch(/\? q : null;/);
  });
  it("comments reach audit records uncut (no length cap on comment)", () => {
    for (const f of ["app/api/governance/review/route.ts", "app/api/governance/policy/route.ts", "app/api/admin/runs/[runId]/route.ts"]) {
      expect(REPO.get(f)).not.toMatch(/comment[^;\n]{0,40}\.(substring|slice)\(/);
    }
  });
  it("content-free writers and helpers store no content key in any write (R7-F3: shorthand, quoted, computed, spreads, direct writes)", () => {
    const free = Object.entries(INVENTORY).filter(([, e]) => (e.role === "writer" || e.role === "helper") && e.content.length === 0);
    expect(free.length).toBeGreaterThan(30);
    const hits: string[] = [];
    const unresolved: string[] = [];
    for (const [file] of free) {
      const r = writeFindings(REPO.get(file)!);
      r.hits.forEach((h) => hits.push(`${file}::${h}`));
      r.unresolved.forEach((u) => unresolved.push(`${file}::${u}`));
    }
    // Exactly the reviewed exceptions: a new content key, or a new write whose data cannot be resolved, fails.
    expect(hits.sort()).toEqual(Object.keys(REVIEWED_NON_AUDIT_HITS).sort());
    expect(unresolved.sort()).toEqual(Object.keys(REVIEWED_UNRESOLVED).sort());
  });
  it.each(Object.entries({ ...REVIEWED_NON_AUDIT_HITS, ...REVIEWED_UNRESOLVED }))("reviewed exception %s is still as reviewed", (site, r) => {
    expect(REPO.get(site.split("::")[0])).toMatch(r.evidence);
  });
  it("projectEvents.ts writes a fixed, content-free field list whatever its callers pass", () => {
    const c = REPO.get("lib/projects/projectEvents.ts")!;
    const add = c.match(/adminDb\.collection\("projectEvents"\)\.add\((\{[\s\S]*?\n {4}\})\);/);
    expect(add).not.toBeNull();
    expect(contentKeysIn(add![1], c)).toEqual([]);
    expect(add![1]).not.toMatch(/\.\.\.args\b|:\s*args\s*[,}]/);
  });
});
