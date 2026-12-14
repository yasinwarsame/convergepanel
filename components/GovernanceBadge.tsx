"use client";

/**
 * Shared governance callout for research synthesis and claim verification surfaces.
 * Wraps OrgGovernanceStatusLine with a simpler prop shape.
 */

import type { LegacyDecidedBy, LegacyReviewBinding } from "@/lib/governance/legacyReviewBinding";
import type { GovernanceVersionState } from "@/lib/governance/approvalPresentation";
import {
  OrgGovernanceStatusLine,
  type OrgGovernanceEvalStatus,
} from "@/components/governance/OrgGovernanceStatusLine";

export type GovernanceBadgeProps = {
  status: string | OrgGovernanceEvalStatus | null | undefined;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  reviewComment?: string | null;
  reviewerEmail?: string | null;
  /** Research runs: whether the recorded decision covers the current report content. */
  reviewBinding?: LegacyReviewBinding | null;
  /** Who made the current decision, from the server's governance read; absent = unknown (no attribution is shown). */
  decidedBy?: LegacyDecidedBy | null;
  /** "not_current" when that decision was made on an earlier version. */
  decisionVersion?: "current" | "not_bound" | "not_current" | null;
  /** server-established version state; absent = unverified (never shown as an approval). */
  versionState?: GovernanceVersionState | null;
  /** Claims and videos: single-version records (see OrgGovernanceStatusLine). */
  singleVersionRecord?: boolean;
  /** the status is the browser's copy, not (yet) confirmed by a server read. */
  statusCached?: boolean;
  theme?: "light" | "dark";
  /** Current user's email; their own address stays unmasked when shown. */
  viewerEmail?: string | null;
  /** Research runs, owner view: submit a revised version after changes were requested. */
  onSubmitRevision?: () => void;
  revisionState?: { busy: boolean; error: string | null };
};

function normalizeStatus(
  status: GovernanceBadgeProps["status"]
): OrgGovernanceEvalStatus | null {
  if (status === "approved" || status === "needs_review" || status === "blocked") {
    return status;
  }
  return null;
}

export function GovernanceBadge({
  status,
  reviewedBy,
  reviewedAt,
  reviewComment,
  reviewerEmail,
  reviewBinding,
  decidedBy,
  decisionVersion,
  versionState,
  singleVersionRecord,
  statusCached,
  theme,
  viewerEmail,
  onSubmitRevision,
  revisionState,
}: GovernanceBadgeProps) {
  const s = normalizeStatus(status);
  return (
    <OrgGovernanceStatusLine
      status={s}
      theme={theme}
      governanceReviewedByUid={reviewedBy ?? null}
      governanceReviewerEmail={reviewerEmail ?? null}
      governanceReviewedAt={reviewedAt ?? null}
      governanceReviewComment={reviewComment ?? null}
      governanceReviewBinding={reviewBinding ?? null}
      governanceDecidedBy={decidedBy ?? null}
      governanceDecisionVersion={decisionVersion ?? null}
      governanceVersionState={versionState ?? null}
      singleVersionRecord={singleVersionRecord === true}
      statusCached={statusCached === true}
      viewerEmail={viewerEmail}
      onSubmitRevision={onSubmitRevision}
      revisionState={revisionState}
    />
  );
}
