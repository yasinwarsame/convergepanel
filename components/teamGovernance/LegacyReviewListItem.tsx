"use client";

/**
 * Review Page Reviewer Display — one legacy row in the team-review
 * queue. Display-only: legacy rows have no adaptive-style detail page in
 * this step, so no "Open review" action is rendered here (matching
 * §25.17's own field list for the legacy row, which excludes it).
 */

import type { EnrichedLegacyTeamRunListItemV1 } from "@/lib/governance/teamReviewQueueEnrichment";
import { claimScoreText } from "@/lib/verification/claimConsensusPresentation";
import { teamReviewDecisionLabel } from "@/lib/governance/approvalPresentation";

/**
 * The consensus text of a legacy team-queue row. The route (`app/api/teams/runs/route.ts`,
 * `applyLegacyConsensusIndependence`) decides from the canonical artifact's persisted per-model rows — `runs/{runId}`
 * for research, `verifications/{verificationId}` for claim verification — whether the stored score may be shown: a
 * withheld score arrives as `consensusScore: null` + `consensusWithheld` and is shown as its reason, never as a number;
 * only a score backed by ≥ 2 independent executing models is shown — plainly, or (claim rows, R5) with the slot-response
 * qualifier when its slots are not each a distinct identified executing model.
 */
export function legacyConsensusText(
  item: Pick<EnrichedLegacyTeamRunListItemV1, "consensusScore" | "consensusWithheld"> & { consensusBasis?: unknown }
): string {
  // R5: the shared claim score renderer — a claim row whose score was computed over panel slot responses
  // (`consensusBasis`, added by the route from the same shared basis as the governance queue) carries the R4 qualifier.
  return claimScoreText(item, (n) => `Consensus ${Math.round(n)}/100`, "No consensus score");
}

function formatCreatedAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export default function LegacyReviewListItem({ item }: { item: EnrichedLegacyTeamRunListItemV1 & { consensusBasis?: "slot_responses"; humanDecisionVersionState?: unknown; humanDecisionByRecordOwner?: true } }) {
  // an approval of a research report is "Approved" only when verified for its current version (never, for
  // this decision model — it records no content binding); a missing state (older payload, failed read) is unverified.
  const decisionLabel = item.humanDecision
    ? teamReviewDecisionLabel(item.humanDecision.action, item.humanDecisionVersionState)
    : "No decision yet";

  return (
    <li className="rounded-xl border border-cp-border bg-cp-surface p-4 shadow-sm sm:p-5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center rounded bg-cp-raised px-2 py-0.5 text-xs font-bold uppercase tracking-wide text-cp-muted">
          Legacy
        </span>
        {item.querySummary ? <span className="text-sm text-cp-text">{item.querySummary}</span> : null}
        <time className="ml-auto shrink-0 text-xs text-cp-muted" dateTime={item.createdAt}>
          {formatCreatedAt(item.createdAt)}
        </time>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-3 text-xs text-cp-muted">
        <span>
          {item.policyFlags.length} policy flag{item.policyFlags.length === 1 ? "" : "s"}
        </span>
        <span aria-hidden>&middot;</span>
        <span>{legacyConsensusText(item)}</span>
        <span aria-hidden>&middot;</span>
        <span>{decisionLabel}</span>
      </div>

      {item.humanDecision && (
        <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border border-cp-border bg-cp-raised px-3 py-2 text-xs">
          <span className="font-medium text-cp-text">{item.humanDecision.reviewer ? item.humanDecision.reviewer.displayName : "Unknown reviewer"}</span>
          <span aria-hidden className="text-cp-muted">
            &middot;
          </span>
          <span className="text-cp-muted">{decisionLabel}</span>
          {item.humanDecisionByRecordOwner === true ? (
            <span className="w-full text-cp-muted">Recorded by the record&apos;s owner — not an independent review</span>
          ) : null}
          <span className="w-full text-cp-muted">Completed {formatCreatedAt(item.humanDecision.decidedAt)}</span>
        </div>
      )}
    </li>
  );
}
