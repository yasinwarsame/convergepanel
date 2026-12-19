/**
 * Workspace Audit Log, Phase TEAM-GOV-I1 — `GET /workspace/team/{workspaceId}/audit`,
 * server-gated. Structural mirror of the Members page: eligibility settled
 * server-side via `resolveWorkspaceAccess()` + `audit.read` BEFORE any UI
 * renders, never a client-side flash-then-hide. This page's own gate is
 * UX only — the audit-events API independently re-authorizes every request.
 */

import { notFound } from "next/navigation";
import { resolveServerComponentIdentity } from "@/lib/auth/resolveServerComponentIdentity";
import { resolveWorkspaceAccess } from "@/lib/workspaces/resolveWorkspaceAccess";
import WorkspaceAuditLogShell from "@/components/workspace/WorkspaceAuditLogShell";
import { WORKSPACE_GOVERNANCE_SUMMARY_ENABLED, WORKSPACE_REVIEW_INTEGRITY_METRICS_ENABLED } from "@/lib/env";

export const dynamic = "force-dynamic";

export default async function WorkspaceAuditLogPage({ params: paramsPromise }: { params: Promise<{ workspaceId: string }> }) {
  const params = await paramsPromise;
  const identity = await resolveServerComponentIdentity();
  if (!identity) {
    notFound();
  }

  const access = await resolveWorkspaceAccess({ uid: identity.uid, workspaceId: params.workspaceId });
  if (!access.granted && access.reason === "lookup_failed") {
    // Distinct from every concealed-denial case below — a transient
    // Firestore/infra failure must never be indistinguishable from a
    // genuine "doesn't exist / not yours". See
    // `app/workspace/projects/[projectId]/page.tsx`'s own doc comment for
    // the established precedent this mirrors. Caught by the app's
    // existing global `app/error.tsx` boundary.
    throw new Error("Something went wrong while loading this page. Please try again.");
  }
  if (!access.granted || access.workspaceType !== "team") {
    notFound();
  }
  if (!access.capabilities.includes("audit.read")) {
    notFound();
  }

  return (
    <WorkspaceAuditLogShell
      workspaceId={params.workspaceId}
      workspaceName={access.workspace.name}
      canReadMembers={access.capabilities.includes("members.read")}
      showGovernanceSummary={WORKSPACE_GOVERNANCE_SUMMARY_ENABLED}
      showReviewIntegrityMetrics={WORKSPACE_REVIEW_INTEGRITY_METRICS_ENABLED}
    />
  );
}
