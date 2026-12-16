import { viewerMayReadDecisionProvenance } from "@/lib/governance/personalReviewScope";
import { legacyDecisionVersionState, type GovernanceVersionState } from "@/lib/governance/legacyReviewBinding";
import "server-only";
import type { RunDocument } from "@/lib/panel/schemas";
import type { ModelId } from "@/lib/types";
import { runDocumentToPublicResults } from "@/lib/user/runDocumentToPublicResults";
import { publicizePanelResults } from "@/lib/panel/publicize";
import {
  parsePersistedAdaptiveOutput,
  parsePersistedLegacyAdaptiveOutput,
  type PersistedAdaptiveOutputV1,
  type PersistedLegacyAdaptiveOutputV1,
} from "@/lib/adaptiveSchema/persistedOutput";
import { parseGovernanceRecord } from "@/lib/adaptiveSchema/governanceRecordParser";
import { attachDeepResearchClaimIds } from "@/lib/verification/attachDeepResearchClaimIds";
import { reconstructModelResults } from "@/lib/adaptiveSchema/reconstructModelResults";
import { retriedIncludedSlotsFromRecord } from "@/lib/adaptiveSchema/savedCopyRetryEvidence";
import { readAdoptedDisplayResults } from "@/lib/adaptiveSchema/adoptedDisplayResults";
import type { AdaptiveModelResult } from "@/lib/adaptiveSchema/types";

/**
 * Team Research Parity, Phase R1 — the ONE canonical interpretation of a
 * persisted research run for a READ response.
 *
 * Extracted verbatim from `GET /api/user/runs/[runId]` (Phase 8C-B3.1 /
 * PERSONAL-RESEARCH-URL-P0 / 11A.4 lineage) so that the Personal route and
 * the Team research detail route emit byte-identical research payloads from
 * the same run document. Nothing here decides WHO may read: every caller must
 * have completed authorization and derived `viewerRole` before calling in.
 *
 * Contract:
 *   - PRESENTATION only — no authorization, no Firestore access of its own,
 *     no writes, no model execution, no synthesis regeneration, no mutation
 *     of the input document.
 *   - `runDocument.perModel` is preferred; the legacy top-level `results`
 *     array is the fallback only when the rehydrated rows are empty.
 *   - The adaptive and legacy-adaptive envelopes are validated through the
 *     real runtime parsers; absent / malformed / unsupported_version are
 *     legitimate outcomes the client renders distinctly, never errors.
 *   - Deep Research claim ids are attached at response time only.
 *   - `personal_reviewer` and `team_reviewer` lose per-model `tokenUsage`
 *     and `latencyMs` (review-integrity redaction); every other role gets
 *     the full row shape.
 *   - `reviewRouting` needs I/O the builder must not own; it is resolved by
 *     the injected `resolveReviewRouting` ONLY when the human-review status
 *     is still `unreviewed` or `pending`, exactly as the route always did.
 */

export type RunReadViewerRole = "owner" | "personal_reviewer" | "team_member" | "team_reviewer";

export type RunReadReviewRouting = "in_queue" | "not_configured" | "unknown";

export type RunReadReviewRoutingResolver = (args: { runId: string; ownerUid: string; requestId?: string }) => Promise<RunReadReviewRouting>;

export type RunReadPayload = {
  ok: true;
  runId: string;
  viewerRole: RunReadViewerRole;
  question: string;
  selectedModels: ModelId[];
  status: string | undefined;
  results: ReturnType<typeof runDocumentToPublicResults>;
  synthesisCache:
    | { report: unknown; schemaVersion: 1; synthesizedBy: string; consensusSummary: unknown | null }
    | null;
  governance:
    | { governanceReviewRequired: boolean; blockedByPolicy: boolean; policyBlockMessage?: string; policyFlags?: string[] }
    | null;
  governanceStatus: "approved" | "needs_review" | "blocked" | null;
  /** whether that status covers the current report version (lib/governance/legacyReviewBinding.ts). */
  governanceVersionState?: GovernanceVersionState;
  adaptive:
    | {
        status: "valid";
        output: PersistedAdaptiveOutputV1;
        humanReview: { status: string; conditions?: string[]; reviewedAt?: string; decidedVia?: string } | null;
        reviewRouting: RunReadReviewRouting;
        /**
         * Step 6.1 — the run's persisted automated evaluation: its status and
         * the policy version it was evaluated under, exactly as stored. Never
         * the evaluation reasons, and never compared to the current policy.
         */
        automatedGovernance: { status: string; policyVersion?: number } | null;
        /**
         * Ruling B (2026-11-02): each model's structured result, rebuilt from the saved responses already in this
         * payload (`results`) with the live validator. Response-time only, never persisted. Additive.
         * Order 40 C: a slot with a verified entry in the run's saved record of the validated result the report used
         * (`runs/{runId}/adaptiveDisplayResults/v1`, passed in by the caller) is that result instead, labelled
         * `savedResultOrigin`. The record itself is never returned.
         */
        modelResults: AdaptiveModelResult[];
      }
    | { status: "absent" | "unsupported_version" | "malformed"; output: null; humanReview: null; reviewRouting: "unknown"; automatedGovernance: null };
  legacyAdaptive:
    | { status: "valid"; output: PersistedLegacyAdaptiveOutputV1 }
    | { status: "absent" | "unsupported_version" | "malformed"; output: null };
};

export async function buildRunReadPayload(args: {
  /**
   * Whether this caller may read the DECISION'S CONTENT (currently the
   * condition strings), as opposed to its neutral status. Decided by the
   * caller, which is the layer that can establish decision provenance.
   * Owner and Team-authorized callers pass true; a personal reviewer passes
   * true only for a decision proven to be inside their own capability.
   */
  mayReadDecisionContent: boolean;
  runId: string;
  data: Record<string, unknown>;
  viewerRole: RunReadViewerRole;
  requestId?: string;
  resolveReviewRouting: RunReadReviewRoutingResolver;
  /**
   * Order 40 C (O-2): the raw display record from its own document `runs/{runId}/adaptiveDisplayResults/v1`, loaded by
   * the caller AFTER its authorization gates (loadAdaptiveDisplayResults). Untrusted; verified below. Absent → #312.
   */
  adaptiveDisplayResults?: unknown;
}): Promise<RunReadPayload> {
  const { runId, data, viewerRole } = args;
  const owner = String(data.userId ?? "");

  const runDocument = data.runDocument as RunDocument | undefined;
  let results = runDocumentToPublicResults(runDocument);
  if (results.length === 0 && Array.isArray(data.results)) {
    results = publicizePanelResults(data.results as unknown[]) as unknown as typeof results;
  }

  const question = String(data.question ?? "");
  const selectedModels = (Array.isArray(data.selectedModels) ? data.selectedModels : []) as ModelId[];
  const status = typeof data.status === "string" ? data.status : undefined;

  const synthesisCache =
    data.synthesizedStructuredReport && data.schemaVersion === 1
      ? {
          report: data.synthesizedStructuredReport,
          schemaVersion: 1 as const,
          synthesizedBy: (data.synthesizedBy as string) || "cached",
          consensusSummary: data.synthesisConsensusSummary ?? null,
        }
      : null;

  const rawGovStatus = data.governanceStatus;
  const orgGovernanceStatus =
    rawGovStatus === "approved" || rawGovStatus === "needs_review" || rawGovStatus === "blocked"
      ? rawGovStatus
      : null;

  const g = data.teamGovernance as
    | {
        policyFlags?: string[];
        blocked?: boolean;
        blockMessage?: string;
        governanceReviewRequired?: boolean;
      }
    | undefined;

  const governance =
    g &&
    (g.policyFlags?.length ||
      g.blocked ||
      g.governanceReviewRequired ||
      (g.blockMessage && String(g.blockMessage).length > 0))
      ? {
          governanceReviewRequired: !!g.governanceReviewRequired,
          blockedByPolicy: !!g.blocked,
          policyBlockMessage: g.blockMessage ? String(g.blockMessage) : undefined,
          policyFlags: Array.isArray(g.policyFlags) ? g.policyFlags : undefined,
        }
      : null;

  // Query-Routing Redesign, Phase 1 — validate the persisted adaptive
  // envelope (if any) through the real runtime parser, never an unchecked
  // cast of Firestore data. Never reruns models or reclassifies to recover
  // from absent/malformed/unsupported-version data.
  const parsedAdaptive = parsePersistedAdaptiveOutput(data.adaptiveOutput);

  // Adaptive Synthesis Report, Phase 1 — compact human-review fields only,
  // and only when a real adaptiveOutput was persisted (governance is never
  // initialized otherwise). Never reviewer name or comment text.
  const mayReadDecisionContent = args.mayReadDecisionContent;
  const parsedGovernance = parsedAdaptive.ok ? parseGovernanceRecord(data.governanceRecord) : { ok: false as const };
  //
  // PHASE 1 — Personal/Team review isolation. `decidedVia` is omitted for a
  // personal reviewer. `"multi_reviewer_panel"` / `"multi_reviewer_owner_override"`
  // are positive assertions that a legacy Team panel exists on this run — a
  // provenance oracle that survives even when no reviewer name, vote or
  // panel object is returned, and it would have re-opened through this
  // sibling exactly what the governance route's `historyScope` closed.
  // Scoped to the Personal capability only: the owner and Team-authorized
  // viewers keep the field.
  //
  // `conditions` is NOT neutral decision metadata. When a multi-reviewer Team
  // panel finalizes, `buildFinalConditionsUnion` copies the supporting
  // reviewers' `approved_with_conditions` vote condition strings VERBATIM
  // into the canonical record, so this field can carry Team reviewer-authored
  // vote content — strictly more than the `decidedVia` provenance flag beside
  // it. It is released only when the caller may read the decision's content;
  // `status` is the neutral part and always stays.
  const humanReview = parsedGovernance.ok
    ? {
        status: parsedGovernance.record.humanReview.status,
        ...(mayReadDecisionContent ? { conditions: parsedGovernance.record.humanReview.conditions } : {}),
        // Step 6.1 — WHEN the decision was made is decision metadata released
        // under the same content gate as `conditions`: a personal reviewer
        // never learns the timing of a decision outside their own capability.
        ...(mayReadDecisionContent && parsedGovernance.record.humanReview.reviewedAt !== undefined
          ? { reviewedAt: parsedGovernance.record.humanReview.reviewedAt }
          : {}),
        ...(viewerMayReadDecisionProvenance(viewerRole)
          ? { decidedVia: parsedGovernance.record.humanReview.decidedVia }
          : {}),
      }
    : null;

  // Resolved only when it changes the displayed status (still
  // unreviewed/pending); a decided run's status is unambiguous without it.
  // The resolver is read-only I/O owned by the caller's module boundary.
  let reviewRouting: RunReadReviewRouting = "unknown";
  if (humanReview && (humanReview.status === "unreviewed" || humanReview.status === "pending")) {
    reviewRouting = await args.resolveReviewRouting({ runId, ownerUid: owner, requestId: args.requestId });
  }

  // Step 6.1 — status and policy version only, field by field; `reasons`,
  // `evaluatedAt` and `notEvaluatedReason` are never projected.
  const persistedAutomated = parsedGovernance.ok ? parsedGovernance.record.automatedGovernance : undefined;
  const automatedGovernance = persistedAutomated
    ? {
        status: persistedAutomated.status,
        ...(persistedAutomated.policyVersion !== undefined ? { policyVersion: persistedAutomated.policyVersion } : {}),
      }
    : null;

  // Phase 11A.4 — response-time only augmentation; never persisted.
  const adaptive: RunReadPayload["adaptive"] = parsedAdaptive.ok
    ? {
        status: "valid" as const,
        output:
          parsedAdaptive.output.schemaId === "deep_research"
            ? { ...parsedAdaptive.output, result: attachDeepResearchClaimIds(runId, parsedAdaptive.output.result) }
            : parsedAdaptive.output,
        humanReview,
        reviewRouting,
        automatedGovernance,
        // Only the notice wording depends on the retry record; the record itself is never returned.
        modelResults: reconstructModelResults(parsedAdaptive.output.schemaId, results, {
          retriedIncludedSlots: retriedIncludedSlotsFromRecord(data.adaptiveRetryUsage, parsedAdaptive.output),
          // Order 40 C: verified against this run, schema and saved slots; malformed or foreign data yields no slots.
          adoptedResults: readAdoptedDisplayResults(args.adaptiveDisplayResults, { runId, schemaId: parsedAdaptive.output.schemaId, rows: results }).slots,
        }),
      }
    : { status: parsedAdaptive.reason, output: null, humanReview: null, reviewRouting: "unknown" as const, automatedGovernance: null };

  // Batch 3 persistence foundation (2C-1) — the SEPARATE legacyAdaptiveOutput
  // family, validated through its own real runtime parser and never
  // conflated with `adaptive.status`.
  const parsedLegacyAdaptive = parsePersistedLegacyAdaptiveOutput(data.legacyAdaptiveOutput);
  const legacyAdaptive: RunReadPayload["legacyAdaptive"] = parsedLegacyAdaptive.ok
    ? { status: "valid" as const, output: parsedLegacyAdaptive.output }
    : { status: parsedLegacyAdaptive.reason, output: null };

  // Governance Follow-Up Hardening / Phase 8C-B3.1 — reviewer roles lose
  // per-model token/latency counts (operational metadata, not review
  // content). Field-by-field removal: same shape and length either way.
  const resultsForResponse =
    viewerRole === "personal_reviewer" || viewerRole === "team_reviewer"
      ? results.map(({ tokenUsage: _tokenUsage, latencyMs: _latencyMs, ...rest }) => rest)
      : results;

  return {
    ok: true,
    runId,
    viewerRole,
    question,
    selectedModels,
    status,
    results: resultsForResponse as RunReadPayload["results"],
    synthesisCache,
    governance,
    governanceStatus: orgGovernanceStatus,
    // Present only with a status to qualify (approved/blocked), so responses without one are byte-unchanged.
    ...(versionStateField(orgGovernanceStatus, data)),
    adaptive,
    legacyAdaptive,
  };
}

function versionStateField(status: string | null, data: Record<string, unknown>): { governanceVersionState?: GovernanceVersionState } {
  if (!status) return {};
  const v = legacyDecisionVersionState(data);
  return v ? { governanceVersionState: v } : {};
}

