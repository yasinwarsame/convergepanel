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
 * On: NEW runs' trust summaries gain the additive `citationApplicability` record (citationApplicability.ts), and
 * reportSummary.ts's deriveSourceGrounding reads it, so the summary bar and the PDF / DOCX / JSON exports show "Not
 * scored" together. Records stored without it keep their stored label. The switch acts at generation time only: turning
 * it off again does not relabel a run that already stored the record. Turning it on is a separate owner decision;
 * INC-3-FROZEN-EXCEPTION-RESULT.md lists the surfaces that would still show the earlier per-model citation percentage.
 * Tests override this module with jest.mock / jest.doMock.
 */
export const CITATION_NOT_APPLICABLE_ENABLED = false as boolean;
