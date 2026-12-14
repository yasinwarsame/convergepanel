/**
 * the version state of a LEGACY TEAM REVIEW decision (`teamRuns/{id}.humanDecision`).
 *
 * This is its own decision model, not legacy research governance: a team administrator decides on a `teamRuns`
 * PROJECTION — a snapshot written once per synthesis (question, score, summary, audit bundle, flags). For a projection of
 * a research run (`runId` set):
 *  - VERIFIED is never established (there is no recorded content binding to compare);
 *  - SUPERSEDED when the run is proven to have been synthesised again after the projection was written (a later
 *    `synthesizedAt`, or a newer projection of the same run) — the decision was made on an earlier version;
 *  - UNVERIFIED otherwise (including a missing run or a failed read).
 * A projection of a claim verification (`verificationId` set, no `runId`) is a single-version record: its decision covers the
 * only version there is. Rejections and escalations are shown as recorded whatever the state (never lowered).
 * Pure: no I/O.
 */
import { strictTimestampMillis } from "@/lib/governance/legacyReviewBinding";
import type { GovernanceVersionState } from "@/lib/governance/approvalPresentation";

export function teamReviewDecisionVersionState(args: {
  runId: string | null | undefined;
  /** the projection's claim-verification link — the ONLY basis for treating it as a single-version record. */
  verificationId?: string | null | undefined;
  /** The projection's own creation time (ISO), i.e. the version the reviewer decided on. */
  projectionCreatedAt: unknown;
  /** The linked research run as read now; null when missing or the read failed. */
  run: Record<string, unknown> | null;
  /** Another projection of the same run was written after this one. */
  newerProjectionExists: boolean;
}): GovernanceVersionState {
  if (!args.runId) {
    // established by record type (a claim-verification projection), never by a missing run link — a research
    // projection written without a runId stays unverified.
    return typeof args.verificationId === "string" && args.verificationId.length > 0 ? "verified" : "unverified";
  }
  if (args.newerProjectionExists) return "superseded";
  if (!args.run) return "unverified";
  const projectedAt = strictTimestampMillis(args.projectionCreatedAt);
  const synthesizedAt = strictTimestampMillis(args.run.synthesizedAt);
  if (projectedAt !== null && synthesizedAt !== null && synthesizedAt > projectedAt) return "superseded";
  return "unverified";
}

export { teamReviewDecisionLabel } from "@/lib/governance/approvalPresentation";
