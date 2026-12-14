"use client";

/**
 * TEAM-RESEARCH-PARITY-R2 — LAYER 3: persisted result rendering.
 *
 * Renders ONE already-authorized, already-loaded, already-interpreted persisted
 * research result (a `PersistedResearchPresentation` from
 * `interpretPersistedRunReadPayload()`) through the SAME `ResultsDisplay` and
 * adaptive renderers the live composer uses. The Personal report page uses it
 * today; the Team report page will place its own chrome around it in R3.
 *
 * It owns exactly: the restore notice, the `ResultsDisplay` wiring, read-only
 * result behaviour, and OPTIONAL delegated actions. It performs NO fetch, NO
 * authentication, NO routing, NO Workspace/Project/assignee logic, NO review
 * mutation, and NO research execution:
 *   - `readOnlyActions` turns the execution affordances into a pointer back to
 *     the composer;
 *   - `allowSynthesisGeneration={false}` (R2 §L) guarantees the renderer never
 *     auto-POSTs `/api/synthesize-panel` — a durable read must render only the
 *     synthesis that was persisted, never create one by being opened.
 *
 * Actions and destinations are delegated, never imported: a caller that passes
 * no `onVerifyClaim` / `onRunFollowUp` / `readOnlyExecutionTarget` gets no
 * fabricated hand-off and no fabricated link, which is what lets Team choose
 * different or absent actions later. This module imports no router and no
 * Personal, Team, Workspace or Project href helper.
 */

import ResultsDisplay, { type ReadOnlyExecutionTarget } from "@/components/ResultsDisplay";
import type { AdaptiveAncillaryPresentation } from "@/components/adaptive/adaptiveAncillaryPresentation";
import type { PersistedResearchPresentation } from "@/lib/research/persistedRunPresentation";
import { governanceRunContextLines } from "@/lib/research/governanceRunContext";
import type { ReportLayout } from "@/lib/research/readableReport/layoutMode";

export type PersistedResearchResultViewProps = {
  presentation: PersistedResearchPresentation;
  /** Delegated "Verify this claim" hand-off (Deep Research findings). Absent → no navigation is fabricated. */
  onVerifyClaim?: (args: { runId: string; claimId: string }) => void;
  /** Delegated "Run follow-up" hand-off. Absent → no navigation is fabricated. */
  onRunFollowUp?: (question: string) => void;
  /**
   * R2-C1 — delegated destination for the read-only single-model "run this
   * question again" pointer. Absent → ROUTE-NEUTRAL: no href is fabricated, no
   * Personal root link, no Team link; execution buttons stay suppressed and
   * the saved result stays fully readable. Personal supplies its own.
   */
  readOnlyExecutionTarget?: ReadOnlyExecutionTarget;
  /**
   * R3-P0 — delegated adaptive ancillary presentation (export action, export
   * history, review & governance). Absent → Personal default, unchanged. A
   * caller that must not expose Personal ancillary surfaces selects
   * `delegated_read_only` and supplies its own surfaces; this view never
   * derives the mode from the presentation's viewerRole.
   */
  adaptiveAncillaryPresentation?: AdaptiveAncillaryPresentation;
  /**
   * #290 Increment 1 — report layout, forwarded unchanged. Absent → classic. Personal and Team shells pass the same
   * value, resolved the same way, so the two surfaces stay one renderer.
   */
  reportLayout?: ReportLayout;
};

/** The execution callbacks stay required by `ResultsDisplay`'s prop contract; in read-only mode they are never invoked. */
const noExecution = () => {};

export default function PersistedResearchResultView({ presentation, onVerifyClaim, onRunFollowUp, readOnlyExecutionTarget, adaptiveAncillaryPresentation, reportLayout }: PersistedResearchResultViewProps) {
  // Step 6.1 — persisted run-level governance context. Same lines for Personal
  // and Team, because both pass the same interpreted presentation.
  const contextLines = governanceRunContextLines(presentation.governanceContext, Date.now());
  return (
    <>
      {contextLines.length > 0 && (
        <ul data-testid="governance-run-context" className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-cp-muted">
          {contextLines.map((line) => (
            <li key={line.key} data-testid={`governance-run-context-${line.key}`}>
              {line.text}
            </li>
          ))}
        </ul>
      )}
      {presentation.restoreNotice && (
        <p className="mt-3 rounded-lg border border-cp-border bg-cp-raised px-3 py-2 text-sm text-cp-muted">
          {presentation.restoreNotice}
        </p>
      )}
      <div className="mt-6">
        <ResultsDisplay
          results={presentation.results}
          synthesizedReport={null}
          question={presentation.question}
          runId={presentation.runId}
          adaptive={presentation.adaptive}
          synthesisStatus={presentation.synthesisReport ? "complete" : "idle"}
          synthesisReport={presentation.synthesisReport}
          synthesisConsensusSummary={presentation.synthesisConsensusSummary as never}
          orgGovernanceStatus={presentation.orgGovernanceStatus}
          orgGovernanceVersionState={presentation.orgGovernanceVersionState}
          teamGovernance={presentation.governance as never}
          readOnlyActions
          readOnlyExecutionTarget={readOnlyExecutionTarget ?? null}
          allowSynthesisGeneration={false}
          onRerun={noExecution}
          onAddModel={noExecution}
          onVerifyClaim={onVerifyClaim}
          onRunFollowUp={onRunFollowUp}
          adaptiveAncillaryPresentation={adaptiveAncillaryPresentation}
          dsProvenance={presentation.dsProvenance}
          reportLayout={reportLayout}
        />
      </div>
    </>
  );
}
