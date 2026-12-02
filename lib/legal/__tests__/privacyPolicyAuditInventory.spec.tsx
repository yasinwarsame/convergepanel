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
const HELPER_MODULES = /from\s+["'][^"']*\/(adaptiveGovernanceSeedPlan|projectEvents|workspaceMembershipEvents|reportReviewWorkspaceAudit)["']/;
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
  "lib/governance/governancePolicyStore.ts": { role: "writer", content: ["email"] },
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
  "app/api/user/projects/route.ts": { role: "writer", content: [] },
  "app/api/user/projects/[projectId]/route.ts": { role: "writer", content: [] },
  "app/api/user/projects/[projectId]/archive/route.ts": { role: "writer", content: [] },
  "app/api/user/projects/[projectId]/restore/route.ts": { role: "writer", content: [] },
  "app/api/user/runs/[runId]/project/route.ts": { role: "writer", content: [] },
  // failed_governance_audits (error records, no submitted content)
  "app/api/verify-video/route.ts": { role: "writer", content: [] },
  "app/api/workspaces/[workspaceId]/video-verifications/route.ts": { role: "writer", content: [] },
  // operator scripts (scripts/): run by staff against Production
  // Persists the record built by lib/admin/systemAdminClaimSafety.ts (which sets adminEmail/targetEmail: classified there).
  "scripts/admin/set-system-admin-claim.ts": { role: "writer", content: [] },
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
  const names = [...audit].map((n) => `["'\`/]${n}(?=["'\`/])`);
  const tokens = new RegExp([...names, ...aliases.map((a) => `\\b${a}\\b`)].join("|"));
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
 * Limits (bounded by the round rule): spreads (`...x`) and objects built in another file are not followed.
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
const CONTENT_FIELD = new RegExp(`(?<![\\w$.])(${CONTENT_KEYS.join("|")})\\s*:(?!:)`);

describe("the content-field detector (R6-F3 negatives and controls)", () => {
  it.each([
    ["email", "writeAuditEvent({ action: 'x', email: user.email })"],
    ["userEmail", "writeAuditEvent({ action: 'x', userEmail: e })"],
    ["actorEmail", "{ actorEmail: actor.email }"],
    ["adminEmail", "{ adminEmail: a }"],
    ["displayName", "{ displayName: u.displayName }"],
    ["workspaceName", "{ workspaceName: ws.name }"],
    ["name", "{ id, name: project.name }"],
    ["title", "{ title: doc.title }"],
    ["justification", "{ justification: body.justification }"],
    ["question", "{ question: q }"],
    ["comment", "{\n  comment: c,\n}"],
  ])("flags %s", (_k, snippet) => {
    expect(snippet).toMatch(CONTENT_FIELD);
  });
  it.each([
    "{ emailCount: 2, nameHash: h, titleLength: 4 }",
    "{ uid, workspaceId, runId, action: 'member.removed' }",
    "{ hasEmail: true, isNamed: false }",
    "{ user: { id } }",
    "x.email: y",
    "const a = cond ? 1 : 2",
  ])("does not flag content-free metadata: %s", (snippet) => {
    expect(snippet).not.toMatch(CONTENT_FIELD);
  });
});

describe("classification matches the code", () => {
  const withContent = Object.entries(INVENTORY).flatMap(([f, e]) => e.content.map((c) => [f, c] as const));
  it.each(withContent)("%s stores %s", (file, c) => {
    expect(REPO.get(file)).toMatch(EVIDENCE[c]);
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
  it("content-free writers pass no content field to an audit writer or event builder", () => {
    const FORBIDDEN = CONTENT_FIELD;
    const free = Object.entries(INVENTORY).filter(([, e]) => e.role === "writer" && e.content.length === 0);
    expect(free.length).toBeGreaterThan(20);
    for (const [file] of free) {
      const c = REPO.get(file)!;
      const calls = c.match(/\b(writeAuditEvent|writeAdaptive\w*AdminAuditEvent|buildWorkspaceMembershipEventDocData|writeProjectEvent)\s*\(\s*\{[\s\S]*?\}\s*\)/g) ?? [];
      for (const call of calls) expect([file, call]).not.toEqual([file, expect.stringMatching(FORBIDDEN)]);
      // Events built first and passed by name: check the object literal bound to that name in the same file.
      for (const m of c.matchAll(/\b(?:writeAuditEvent|writeAdaptive\w*AdminAuditEvent|buildWorkspaceMembershipEventDocData|writeProjectEvent)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*[,)]/g)) {
        const def = c.match(new RegExp(`(?:const|let)\\s+${m[1]}\\b[^=]*=\\s*\\{[\\s\\S]*?\\n\\s*\\};`));
        if (def) expect([file, m[1], def[0]]).not.toEqual([file, m[1], expect.stringMatching(FORBIDDEN)]);
      }
    }
  });
});
