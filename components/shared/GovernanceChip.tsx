/**
 * Governance status chip (History, Workspace research lists, Team project lists/details, claim and video lists).
 *
 * an approval is shown as "Approved" ONLY when the server established that it covers the current version
 * (`versionState === "verified"`). A missing version state — older payload, a viewer not served it, loading — is shown as
 * "Approval not verified", never as an approval. See lib/governance/approvalPresentation.ts.
 */

import type { PanelHistoryGovernanceStatus } from "@/lib/user/panelHistory";
import { governanceStatusPresentation, type GovernanceVersionState } from "@/lib/governance/approvalPresentation";

export function GovernanceChip({
  status,
  versionState,
  singleVersionRecord,
  statusCached,
}: {
  status?: PanelHistoryGovernanceStatus;
  versionState?: GovernanceVersionState | null;
  /** Claims and videos only: single-version records (content written once, at creation), so a decision covers the only version. */
  singleVersionRecord?: boolean;
  /** the status is the browser's cached copy, not confirmed by the server since (never shown as "Approved"). */
  statusCached?: boolean;
}) {
  const p = governanceStatusPresentation(status, singleVersionRecord ? "verified" : versionState, { cached: statusCached === true });
  if (!p) return null;
  const cfg =
    p.tone === "approved"
      ? { dot: "bg-emerald-500", textCls: "text-emerald-800" }
      : p.tone === "blocked"
        ? { dot: "bg-red-500", textCls: "text-red-800" }
        : p.tone === "unverified"
          ? { dot: "bg-slate-400", textCls: "text-cp-muted" }
          : { dot: "bg-amber-500", textCls: "text-amber-900" };
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 self-center rounded-full border border-cp-border bg-cp-surface px-2 py-0.5 text-[10px] font-semibold ${cfg.textCls}`}
      aria-label={`Governance: ${p.description}`}
    >
      <span className={`h-2 w-2 rounded-full ${cfg.dot}`} aria-hidden />
      {p.label}
    </span>
  );
}
