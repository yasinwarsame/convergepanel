/**
 * PR #342 (owner directive 2026-12-01, R2-MAJOR-3): repository-wide audit-write inventory tied to the public Privacy
 * Policy's audit disclosure.
 *
 * A. Discovery: every production source file under app/ and lib/ that names an audit collection (`admin_audit_logs`,
 *    `workspaceMembershipEvents`), an exported audit-collection constant, or an audit writer / shared helper.
 *    Comments are stripped first, so a doc comment neither counts nor hides a call.
 * B. INVENTORY below is the reviewed classification: each file's role and the content classes it can store.
 * C. A new, unclassified file fails ("unclassified"); a removed or renamed one fails ("stale").
 * D. Every content class any writer can store must be disclosed on the Privacy Policy (DISCLOSURE).
 * E. Indirect writers and shared helpers are included (writer modules, builders, repair jobs, mutations).
 * F. Deliberate-breakage checks for this file are recorded in the PR evidence.
 *
 * Classes describe what a row CAN contain today. This test does not change any writer's runtime contract.
 */
import fs from "fs";
import path from "path";
import { renderToStaticMarkup } from "react-dom/server";
import PrivacyPage from "@/app/privacy/page";

const ROOT = path.resolve(__dirname, "../../..");

type Content = "excerpt200" | "email" | "fullQuestion" | "comment" | "videoFileName" | "projectName";
type Role = "writer" | "helper" | "reader" | "redactor";
interface Entry { role: Role; content: Content[] }

const INVENTORY: Record<string, Entry> = {
  // admin_audit_logs: governance and admin rows
  // Shared helpers: they cap the question and pass every other caller field through; callers carry email/comment.
  "lib/governance/auditLog.ts": { role: "helper", content: ["excerpt200"] },
  "lib/governance/governanceAuditRow.ts": { role: "helper", content: ["excerpt200"] },
  "lib/admin/auditLog.ts": { role: "helper", content: ["email"] },
  "lib/governance/evaluateAndStore.ts": { role: "writer", content: ["excerpt200", "email"] },
  "app/api/governance/review/route.ts": { role: "writer", content: ["excerpt200", "email", "comment", "videoFileName"] },
  "app/api/admin/runs/[runId]/route.ts": { role: "writer", content: ["excerpt200", "email", "comment", "videoFileName"] },
  "app/api/governance/audit/backfill/route.ts": { role: "writer", content: ["excerpt200", "email", "comment"] },
  "app/api/governance/policy/route.ts": { role: "writer", content: ["email", "comment"] },
  "app/api/admin/users/[uid]/override/route.ts": { role: "writer", content: ["email"] },
  "app/api/admin/users/[uid]/stripe/cancel/route.ts": { role: "writer", content: ["email"] },
  "app/api/admin/users/[uid]/stripe/reactivate/route.ts": { role: "writer", content: ["email"] },
  "app/api/admin/users/[uid]/stripe/sync/route.ts": { role: "writer", content: ["email"] },
  "lib/admin/systemAdminClaimSafety.ts": { role: "writer", content: ["email"] },
  // admin_audit_logs: adaptive review/export writers (content-free by contract: ids, statuses, counts only)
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
  // workspaceMembershipEvents: team-workspace audit
  "lib/workspaces/workspaceMembershipEvents.ts": { role: "helper", content: ["fullQuestion", "projectName"] },
  "lib/workspaces/reportReviewWorkspaceAudit.ts": { role: "helper", content: ["fullQuestion"] },
  "lib/workspaces/reportReviewAssignmentAudit.ts": { role: "writer", content: ["fullQuestion"] },
  "lib/workspaces/reportReviewDecisionMutation.ts": { role: "writer", content: ["fullQuestion"] },
  "lib/workspaces/reportReviewMutations.ts": { role: "writer", content: ["fullQuestion"] },
  "lib/firestore/teamRunSnapshots.ts": { role: "writer", content: ["fullQuestion", "projectName"] },
  "lib/projects/setTeamRunAssignee.ts": { role: "writer", content: ["fullQuestion", "projectName"] },
  "lib/firestore/teamProjects.ts": { role: "writer", content: ["projectName"] },
  "lib/firestore/workspaceMemberships.ts": { role: "writer", content: [] },
  "lib/sourceStanding/standingFirestore.ts": { role: "writer", content: [] },
  // readers and redactors (write no new content)
  "app/api/admin/users/[uid]/details/route.ts": { role: "reader", content: [] },
  "app/api/governance/audit/route.ts": { role: "reader", content: [] },
  "lib/workspaces/listWorkspaceAuditEvents.ts": { role: "reader", content: [] },
  "lib/firestore/researchDeletion.ts": { role: "redactor", content: [] },
};

/** The public wording that discloses each content class. */
const DISCLOSURE: Record<Content, string> = {
  excerpt200: "the first 200 characters of a question or claim you submitted",
  email: "email addresses and account identifiers",
  fullQuestion: "your full research question (in team workspace entries)",
  comment: "review and policy comments in full",
  videoFileName: "video file names and video details",
  projectName: "project names",
};

/** Code evidence that a class really is (or is not) what the file stores. */
const EVIDENCE: Record<Content, RegExp> = {
  excerpt200: /\.(substring|slice)\(0, 200\)|auditQuestionFromDoc\(|\(params\.input\.question \|\| ""\)\.substring\(0, 200\)/,
  email: /\b(runOwnerEmail|byEmail|targetEmail|email)\b/,
  fullQuestion: /runQuestion/,
  comment: /\bcomment\b/,
  videoFileName: /fileName/,
  projectName: /\bprojectName\b/,
};

const AUDIT_TOUCH =
  /admin_audit_logs|workspaceMembershipEvents|GOVERNANCE_AUDIT_COLLECTION|\bAUDIT_COLLECTION\b|WORKSPACE_AUDIT_COLLECTION|\bwriteAuditEvent\s*\(|\bwriteAuditLog\s*\(|\bwriteGuardedGovernanceAuditRow\s*\(|\bwriteAdaptive\w*AdminAuditEvent\s*\(|\bwriteReportReviewWorkspaceAuditEvent\s*\(|\bbuildWorkspaceMembershipEventDocData\s*\(/;

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "__tests__" || e.name === "node_modules") continue;
      walk(rel, out);
    } else if (/\.(ts|tsx)$/.test(e.name) && !/\.(spec|test)\.tsx?$/.test(e.name)) out.push(rel);
  }
  return out;
}
const src = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const code = (rel: string) => src(rel).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const text = (html: string) =>
  html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();

const TOUCHING = [...walk("app"), ...walk("lib")].filter((f) => AUDIT_TOUCH.test(code(f))).sort();
const privacy = text(renderToStaticMarkup(<PrivacyPage />));

describe("audit-write inventory is complete (discovery)", () => {
  it("discovers a non-trivial set of audit writers", () => {
    expect(TOUCHING.length).toBeGreaterThanOrEqual(40);
  });
  it("every file that touches an audit collection or writer is classified (a new writer fails here)", () => {
    expect(TOUCHING.filter((f) => !(f in INVENTORY))).toEqual([]);
  });
  it("no inventory entry is stale", () => {
    expect(Object.keys(INVENTORY).filter((f) => !TOUCHING.includes(f))).toEqual([]);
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
});

describe("classification matches the code", () => {
  const withContent = Object.entries(INVENTORY).flatMap(([f, e]) => e.content.map((c) => [f, c] as const));
  it.each(withContent)("%s stores %s", (file, c) => {
    expect(code(file)).toMatch(EVIDENCE[c]);
  });
  it("the shared helpers cap the submitted question at 200 characters", () => {
    expect(code("lib/governance/auditLog.ts")).toMatch(/event\.question\.trim\(\)\.substring\(0, 200\)/);
    expect(code("lib/governance/governanceAuditRow.ts")).toMatch(/event\.question\.trim\(\)\.substring\(0, 200\)/);
  });
  it("workspace audit rows keep the full question (no truncation in the snapshot)", () => {
    expect(code("lib/workspaces/reportReviewWorkspaceAudit.ts")).toMatch(/\? q : null;/);
  });
  it("comments reach admin_audit_logs uncut (no length cap on comment)", () => {
    for (const f of ["app/api/governance/review/route.ts", "app/api/governance/policy/route.ts", "app/api/admin/runs/[runId]/route.ts"]) {
      expect(code(f)).not.toMatch(/comment[^;\n]{0,40}\.(substring|slice)\(/);
    }
  });
  it("content-free writers pass no content field to an audit writer or event builder", () => {
    const FORBIDDEN = /\b(question|runQuestion|claim|claimText|comment|conditions|runOwnerEmail|targetEmail|byEmail|fileName|projectName)\s*:/;
    const free = Object.entries(INVENTORY).filter(([, e]) => e.role === "writer" && e.content.length === 0);
    expect(free.length).toBeGreaterThan(10);
    for (const [file] of free) {
      const calls = code(file).match(/\b(writeAuditEvent|writeAdaptive\w*AdminAuditEvent|buildWorkspaceMembershipEventDocData)\s*\(\s*\{[\s\S]*?\}\s*\)/g) ?? [];
      for (const call of calls) expect([file, call]).not.toEqual([file, expect.stringMatching(FORBIDDEN)]);
    }
  });
});
