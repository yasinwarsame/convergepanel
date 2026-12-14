/**
 * P0 research-results restoration (2026-11-01).
 *
 * `ResultsDisplay` renders this when a run has model rows but nothing to put in the comprehensive view: no adaptive
 * result, no consensus report and no persisted synthesis. That view needs a Unified Answer.
 *
 * Before this existed, that state showed "No unified answer yet. Run the panel…". It hid saved model responses behind
 * copy meant for a question that was never run, and that is what users saw for completed saved runs whose analysis was
 * never persisted.
 *
 * Contract (owner ruling, P0):
 *   - Every model response with text is shown, under the run's own recorded identity for that slot.
 *   - Unified Answer, consensus, Agreement / Disagreement Map and synthesis are each named, in one notice, as unavailable,
 *     not available yet, or pending. Nothing is inferred, merged or presented as a multi-model conclusion.
 *   - Models that failed, or that succeeded with no text, are listed with their recorded status. The count in the
 *     heading is exactly the number of responses shown.
 *   - With no usable response at all it says so, and never invites re-running a run that already completed.
 *   - Pure presentation: no fetch, no synthesis trigger, no model call. The governance banner is the caller's.
 */

import type { ModelResult } from "@/lib/types";
import { runModelIdentityLabel, runModelProvenanceFromResultRow } from "@/lib/panel/runModelIdentity";
import SavedResponseBody, { notRespondedText } from "@/components/research/SavedResponseBody";

export { notRespondedText };

export type ResponsesWithoutAnalysisProps = {
  /** Every row of the run, in recorded order: successful and failed. */
  results: ModelResult[];
  /** Successful rows that carry non-empty text (the caller's own `okResults`). */
  responses: ModelResult[];
  /** Reads a row's text the same way the comprehensive view does. */
  textOf: (result: ModelResult) => string;
  synthesisStatus: "idle" | "loading" | "complete" | "error";
  /**
   * The caller's synthesis policy (`allowSynthesisGeneration`). True only on the live composer, where the renderer
   * itself may still start the synthesis. False on durable reads, which never generate one.
   */
  analysisMayStillBeGenerated?: boolean;
  orgGovernanceStatus?: "approved" | "needs_review" | "blocked" | null;
};

export const UNAVAILABLE_ANALYSIS_SECTIONS = ["Unified Answer", "Consensus", "Agreement / Disagreement Map", "Synthesis Report"] as const;

type AnalysisState = "pending" | "not_yet" | "failed" | "unavailable";

function analysisState(status: ResponsesWithoutAnalysisProps["synthesisStatus"], mayStillBeGenerated: boolean): AnalysisState {
  if (status === "loading") return "pending";
  if (status === "error") return "failed";
  return mayStillBeGenerated ? "not_yet" : "unavailable";
}

/**
 * One notice (owner follow-up to #276): the state, then every analysis section named once, then where the responses
 * are. Every section shares the same state, so naming each one after the state keeps each section's status
 * discoverable without repeating it four times.
 */
const STATE_LEAD: Record<AnalysisState, string> = {
  pending: "Being generated:",
  not_yet: "Not generated yet:",
  failed: "Unavailable for this run (the synthesis could not be generated):",
  unavailable: "Not available for this run:",
};

const STATE_TAIL: Record<AnalysisState, string> = {
  pending: "The model responses are shown below in the meantime.",
  not_yet: "The model responses are shown below.",
  failed: "The model responses are shown below.",
  unavailable: "The model responses are shown below from their saved text.",
};

/** Machine-readable per-section status, kept on each named section. */
const SECTION_STATUS: Record<AnalysisState, string> = { pending: "pending", not_yet: "not-yet", failed: "unavailable", unavailable: "unavailable" };

/** "A, B, C and D", each name its own element carrying its status. */
function SectionNames({ state }: { state: AnalysisState }) {
  const last = UNAVAILABLE_ANALYSIS_SECTIONS.length - 1;
  return (
    <span data-testid="unavailable-analysis-sections">
      {UNAVAILABLE_ANALYSIS_SECTIONS.map((name, i) => (
        <span key={name}>
          {i === 0 ? "" : i === last ? " and " : ", "}
          <span data-section={name} data-status={SECTION_STATUS[state]}>
            {name}
          </span>
        </span>
      ))}
    </span>
  );
}

const ORG_STATUS_LINE: Record<"needs_review" | "blocked", string> = {
  needs_review: "Governance status: needs review before acting on this result.",
  // a block may be a reviewer's or carried over from an earlier version — not attributed to policy here.
  blocked: "Governance status: blocked — do not act on this result.",
};

export default function ResponsesWithoutAnalysis({ results, responses, textOf, synthesisStatus, analysisMayStillBeGenerated = false, orgGovernanceStatus = null }: ResponsesWithoutAnalysisProps) {
  const shown = new Set(responses);
  // Every row that is not displayed is accounted for: a failure, or a success that carried no text.
  const notShown = results.filter((r) => !shown.has(r));
  const label = (r: ModelResult) => runModelIdentityLabel(runModelProvenanceFromResultRow(r));
  const state = analysisState(synthesisStatus, analysisMayStillBeGenerated);
  const orgLine = orgGovernanceStatus === "needs_review" || orgGovernanceStatus === "blocked" ? ORG_STATUS_LINE[orgGovernanceStatus] : null;

  if (responses.length === 0) {
    return (
      <section data-testid="responses-without-analysis" data-state="no-usable-response" className="space-y-4">
        <div className="rounded-xl border border-slate-200 bg-white px-6 py-6 text-sm text-slate-700">
          <h3 className="text-sm font-semibold text-slate-900">No model returned a usable response</h3>
          <p className="mt-1">
            This run finished, but none of its {results.length} model{results.length === 1 ? "" : "s"} returned a response that can be shown, so there is no Unified Answer.
          </p>
          {orgLine && <p className="mt-2 font-medium text-slate-900" data-testid="org-governance-status">{orgLine}</p>}
        </div>
        {notShown.length > 0 && <ModelsWithoutResponse rows={notShown} label={label} />}
      </section>
    );
  }

  return (
    <section data-testid="responses-without-analysis" data-state={`analysis-${state === "not_yet" ? "not-yet" : state}`} className="space-y-6">
      <div className="rounded-xl border border-amber-200 bg-amber-50 px-6 py-5 text-sm text-amber-900" role="status">
        <h3 className="text-sm font-semibold">
          {responses.length} of {results.length} models returned a response
        </h3>
        <p className="mt-1" data-testid="analysis-state-notice">
          {STATE_LEAD[state]} <SectionNames state={state} />. {STATE_TAIL[state]}
        </p>
        {orgLine && <p className="mt-2 font-medium" data-testid="org-governance-status">{orgLine}</p>}
      </div>

      <div className="rounded-xl border border-slate-200 bg-white p-6">
        <h3 className="mb-4 text-lg font-semibold text-slate-900">Model responses</h3>
        {responses.map((result) => (
          <div key={result.modelId} className="mb-5 last:mb-0" data-testid="saved-model-response" data-model-id={result.modelId}>
            {/* The run's own recorded identity for this slot, never a product label. */}
            <h4 className="mb-2 font-medium text-slate-900">{label(result)}</h4>
            <SavedResponseBody text={textOf(result)} />
          </div>
        ))}
      </div>

      {notShown.length > 0 && <ModelsWithoutResponse rows={notShown} label={label} />}
    </section>
  );
}

/** Rows not displayed as a response: their recorded status, or "returned no text" for a success with empty text. */
function ModelsWithoutResponse({ rows, label }: { rows: ModelResult[]; label: (r: ModelResult) => string }) {
  return (
    <div className="rounded-xl border border-red-200 bg-red-50 p-6" data-testid="failed-models">
      <h3 className="mb-2 text-sm font-semibold text-red-900">Models without a response</h3>
      <ul className="space-y-1 text-sm text-red-800">
        {rows.map((r) => (
          <li key={r.modelId}>
            {label(r)}: {r.status === "ok" || r.status === "substituted" ? "returned no text" : notRespondedText(r.status)}
          </li>
        ))}
      </ul>
    </div>
  );
}
