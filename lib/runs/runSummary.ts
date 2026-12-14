/**
 * Phase 7C — shared base run-summary serializer, extracted from
 * `app/api/user/workspace/runs/route.ts`'s private `toSummary()` (the
 * original, unmodified formula — this extraction is a mechanical move, not
 * a rewrite). Previously duplicated verbatim in
 * `lib/projects/projectRunSummary.ts` because Route Handler files can't
 * export private helpers for reuse; both consumers now share this one
 * implementation.
 *
 * `WorkspaceRunSummary` (workspace/runs route) is exactly `RunSummaryBase`.
 * `ProjectRunSummary` (project-runs route) is `RunSummaryBase` plus one
 * additive field, `projectId` — see `lib/projects/projectRunSummary.ts`.
 * Neither consumer's external response shape changes as a result of this
 * extraction.
 */

import { legacyDecisionVersionState, type GovernanceVersionState } from "@/lib/governance/legacyReviewBinding";
import "server-only";
import type { ModelId } from "@/lib/types";
import type { QueryType } from "@/lib/adaptiveSchema/types";
import {
  consensusScoreWithheldReason,
  storedRunConsensusIndependence,
  type ConsensusScoreWithheldReason,
} from "@/lib/panel/independentVoices";

export type RunSummaryBase = {
  id: string;
  at: string;
  question: string;
  selectedModels: ModelId[];
  status?: string;
  modelsOk?: number;
  modelsTotal?: number;
  synthesisConsensusScore?: number;
  /**
   * Present (and `synthesisConsensusScore` absent) when the run stores a synthesis consensus score that is not
   * presentable as multi-model agreement: its persisted rows reduce to fewer than two independent executing models, or
   * carry no execution identity (`storedRunConsensusIndependence`). The stored score itself is never changed.
   */
  synthesisConsensusWithheld?: ConsensusScoreWithheldReason;
  governanceStatus?: "approved" | "needs_review" | "blocked";
  /** whether that status covers the current report version; absent = unverified (never an approval). */
  governanceVersionState?: GovernanceVersionState;
  hasAdaptiveOutput?: boolean;
  adaptiveSchemaId?: QueryType;
};

export function normalizeGovernanceStatus(v: unknown): "approved" | "needs_review" | "blocked" | undefined {
  if (v === "approved" || v === "needs_review" || v === "blocked") return v;
  return undefined;
}

/** Raw seconds/nanoseconds off a Firestore Timestamp — never `.toMillis()`, which truncates below millisecond precision. See `workspaceRunsCursor.ts`/`projectRunsCursor.ts`. */
export function firestoreSecondsNanos(value: unknown): { seconds: number; nanoseconds: number } {
  if (value && typeof value === "object" && "seconds" in value && "nanoseconds" in value) {
    const v = value as { seconds: unknown; nanoseconds: unknown };
    if (typeof v.seconds === "number" && typeof v.nanoseconds === "number") {
      return { seconds: v.seconds, nanoseconds: v.nanoseconds };
    }
  }
  return { seconds: 0, nanoseconds: 0 };
}

export function firestoreMillisForDisplay(value: unknown): number {
  if (value && typeof value === "object" && "toMillis" in value && typeof (value as { toMillis: () => number }).toMillis === "function") {
    return (value as { toMillis: () => number }).toMillis();
  }
  return 0;
}

export function toRunSummaryBase(id: string, data: Record<string, unknown>): RunSummaryBase {
  const sortKey = firestoreMillisForDisplay(data.createdAt);
  const perModel =
    (data.runDocument as { perModel?: unknown[] } | undefined)?.perModel ??
    (data.resultsCompact as { perModel?: unknown[] } | undefined)?.perModel;
  const modelsTotal = Array.isArray(perModel)
    ? perModel.length
    : Array.isArray(data.selectedModels)
      ? (data.selectedModels as unknown[]).length
      : 0;
  const modelsOk = Array.isArray(perModel)
    ? (perModel as { status?: string }[]).filter((p) => p.status === "ok").length
    : undefined;

  const synSum = data.synthesisConsensusSummary as { overallConsensusScore?: number } | undefined;
  const storedScore = typeof synSum?.overallConsensusScore === "number" ? synSum.overallConsensusScore : undefined;
  const withheld = storedScore === undefined ? undefined : consensusScoreWithheldReason(storedRunConsensusIndependence(data));
  const synthesisConsensusScore = withheld ? undefined : storedScore;

  const versionState = legacyDecisionVersionState(data);
  const adaptiveOutput = data.adaptiveOutput as { schemaId?: unknown } | undefined;
  const hasAdaptiveOutput = !!adaptiveOutput && typeof adaptiveOutput.schemaId === "string";

  return {
    id,
    at: new Date(sortKey || Date.now()).toISOString(),
    question: String(data.question ?? ""),
    selectedModels: (Array.isArray(data.selectedModels) ? data.selectedModels : []) as ModelId[],
    status: typeof data.status === "string" ? data.status : undefined,
    modelsOk,
    modelsTotal: modelsTotal || undefined,
    synthesisConsensusScore,
    ...(withheld ? { synthesisConsensusWithheld: withheld } : {}),
    governanceStatus: normalizeGovernanceStatus(data.governanceStatus),
    ...(versionState ? { governanceVersionState: versionState } : {}),
    ...(hasAdaptiveOutput ? { hasAdaptiveOutput, adaptiveSchemaId: adaptiveOutput!.schemaId as QueryType } : {}),
  };
}
