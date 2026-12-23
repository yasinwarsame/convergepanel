/**
 * Quality INC-5 (SC-01) — the evidence_review list-attribution rollout switch, EVIDENCE_REVIEW_LIST_ATTRIBUTION_ENABLED.
 *
 * Deliberately a COMPILE-TIME constant, not an environment variable, following lib/research/readableReport/
 * layoutRollout.ts and lib/workspaces/reportReviewRollout.ts: `lib/env.ts` is frozen byte for byte by the boundary
 * suites (readableFrozenFiles.spec.ts, dsProvenanceUiBoundaries.spec.ts, secretBoundary.spec.ts), so adding the flag
 * there needs an owner frozen-file exception. Until then this constant is the flag, and it is off.
 *
 * Off (default): buildEvidenceReviewResult's output is byte-identical to before INC-5. On, for NEW runs only: the four
 * list fields are aggregated with real model ids, and every item not shown is recorded in `omittedListItems`. Turning
 * it on requires a separate, reviewed change. Tests override this module with jest.doMock.
 */
export const EVIDENCE_REVIEW_LIST_ATTRIBUTION_ENABLED = false as boolean;
