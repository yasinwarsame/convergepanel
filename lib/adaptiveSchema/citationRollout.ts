/**
 * Quality INC-3 (FA-2) — the citation-applicability rollout switch, CITATION_NOT_APPLICABLE_ENABLED.
 *
 * Deliberately a COMPILE-TIME constant, not an environment variable, following lib/research/readableReport/
 * layoutRollout.ts and lib/workspaces/reportReviewRollout.ts: `lib/env.ts` is frozen byte for byte by the boundary
 * suites (readableFrozenFiles.spec.ts, dsProvenanceUiBoundaries.spec.ts, dsExportBoundaries.spec.ts,
 * secretBoundary.spec.ts pin its blob 2b81ae72), so adding the flag there needs an owner frozen-file exception. Until
 * then this constant is the flag, and it is off.
 *
 * Off (default): finalizeAdaptiveRun's trust summary is byte-identical to main — no field added, nothing recomputed.
 * On: the trust summary gains the additive `citationApplicability` record (citationApplicability.ts). Turning it on
 * requires a separate, reviewed change AND the pinned-consumer exception recorded in INC-3-RESULT.md: until
 * reportSummary.ts's deriveSourceGrounding reads the record, no surface (web or export) shows the new state.
 * Tests override this module with jest.mock / jest.doMock.
 */
export const CITATION_NOT_APPLICABLE_ENABLED = false as boolean;
