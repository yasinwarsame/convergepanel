/**
 * tripwire for the single-version rule (`governanceVersionStateFor`): a claim (`verifications`) or video
 * (`videoVerifications`) governance decision is treated as covering the record's only version because those records'
 * content is written once, at creation; every later write is governance state only. This pins the set of source files
 * that name either collection AND contain a Firestore-style write call:
 *  - creation: lib/firestore/verifications.ts, app/api/verify-video/route.ts, the two workspace creation routes;
 *  - governance-only writes: evaluateAndStore, governanceBackfill, the review route and the admin override (status,
 *    reasons, meta, review fields);
 *  - the rest only read (their `.set(` is a Map / Set call or a comment).
 * A new file here, or a changed one that starts rewriting claim/video CONTENT, must be reviewed: if content can change
 * after a decision, the single-version rule no longer holds and those records need a content binding like research runs.
 * (A tripwire, not a proof: it cannot see a write that names the collection through a variable in another file.)
 */
import { execFileSync } from "child_process";

const REVIEWED = [
  "app/api/admin/runs/[runId]/route.ts",
  "app/api/governance/audit/backfill/route.ts",
  "app/api/governance/audit/route.ts",
  "app/api/governance/queue/route.ts",
  "app/api/governance/review/route.ts",
  "app/api/teams/audit-export/route.ts",
  // reads `verifications` (Workspace-binding check) inside the decision transaction; writes only teamRuns + admin_audit_logs.
  "app/api/teams/runs/[runId]/decision/route.ts",
  "app/api/teams/runs/route.ts",
  "app/api/verify-video/route.ts",
  "app/api/workspaces/[workspaceId]/verifications/route.ts",
  "app/api/workspaces/[workspaceId]/video-verifications/route.ts",
  "lib/firestore/teamClaimVerifications.ts",
  "lib/firestore/teamVideoVerifications.ts",
  "lib/firestore/verifications.ts",
  "lib/governance/evaluateAndStore.ts",
  "lib/governance/governanceBackfill.ts",
  "lib/governance/legacyReviewReadDomain.ts",
  "lib/governance/workspaceGovernanceSummary.ts",
  "lib/workspaces/listTeamClaimVerifications.ts",
  "lib/workspaces/listTeamVideoVerifications.ts",
];

it("the files that name the claim/video collections and contain a write call are exactly the reviewed set", () => {
  const named = execFileSync("git", ["grep", "-lE", '"(verifications|videoVerifications)"', "--", "app/*.ts", "app/*.tsx", "lib/*.ts", "lib/*.tsx"], { encoding: "utf8" })
    .split("\n")
    .filter((f) => f && !f.includes("__tests__"));
  const writing = named.filter((f) => /\.(set|update|create)\(/.test(require("fs").readFileSync(f, "utf8")));
  expect(writing.sort()).toEqual([...REVIEWED].sort());
});
