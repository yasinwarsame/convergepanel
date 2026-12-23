/**
 * Quality INC-1 — the analysis-version stamp (historical-compatibility foundation, constraint B).
 *
 * Every adaptive record persisted from now on carries `analysisVersion`: the version of the analysis rules
 * (alignment, scoring, gate, trust) that computed it. The stamp is written ONCE, at generation time, on the two
 * persisted envelopes (`runs/{runId}.adaptiveOutput` and `runs/{runId}.legacyAdaptiveOutput`, see orchestrate.ts's
 * attachAdaptiveEnvelope / attachLegacyAdaptiveEnvelope). It is an envelope-level field: it covers every computed
 * field inside that record, and it never changes the shape of the result objects themselves.
 *
 * Rules (owner safeguards for INC-1):
 *   - A record WITHOUT the field is a legacy record. Its version is unknown, and it stays unknown: no reader ever
 *     invents, infers or backfills a historical version value, and nothing writes the field onto an existing record.
 *   - No read path recomputes anything. A stored record — legacy, current or from a future version — is rendered and
 *     exported from its stored values only. `classifyAnalysisVersion` only labels what is stored; it never triggers a
 *     rebuild (pinned by analysisVersionLegacy.spec.ts: no analysis builder is reachable from the read path).
 *   - A version newer than CURRENT_ANALYSIS_VERSION (a record written by a later deployment, read by an older one) is
 *     "unsupported_future": its stored data is still shown as-is, and the classification flags it so a reader can say
 *     the record was produced by rules this build does not know. It is never downgraded or re-derived.
 *   - A stamp that is present but not a positive integer is "unrecognized": also shown as stored, also flagged.
 *
 * Versioning: version 1 is the first stamped analysis contract. Increments developed together before their first
 * release (INC-2 gate cause, INC-3 citation applicability) ship under version 1 because no version-1 record has been
 * persisted anywhere yet; each additive field is also self-describing (absent = not computed). A later change to an
 * already-released rule bumps this constant.
 *
 * Client-safe (no "server-only"): readers in components/ may classify a stored record.
 */

/** The analysis-rules version this build writes onto every newly persisted adaptive record. */
export const CURRENT_ANALYSIS_VERSION = 1;

/** The additive, optional envelope field. Absent on every record persisted before INC-1 (legacy). */
export interface AnalysisVersionStamp {
  analysisVersion?: number;
}

export type AnalysisVersionClassification =
  /** No stamp: persisted before INC-1. The version is unknown and is never invented. */
  | { kind: "legacy" }
  /** Stamped with a version this build knows (1 … CURRENT_ANALYSIS_VERSION). */
  | { kind: "known"; version: number; isCurrent: boolean }
  /** Stamped with a version newer than this build knows. Render the stored data as-is; flag it. */
  | { kind: "unsupported_future"; version: number }
  /** A stamp is present but is not a positive integer (corrupted or hand-edited). Render as stored; flag it. */
  | { kind: "unrecognized" };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Labels the stored stamp of a persisted envelope. Pure, never throws, never mutates `record`, never reads anything
 * but `record.analysisVersion`. A non-object record has no stamp and classifies as legacy.
 */
export function classifyAnalysisVersion(record: unknown): AnalysisVersionClassification {
  if (!isPlainObject(record) || !("analysisVersion" in record) || record.analysisVersion === undefined) {
    return { kind: "legacy" };
  }
  const v = record.analysisVersion;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) return { kind: "unrecognized" };
  if (v > CURRENT_ANALYSIS_VERSION) return { kind: "unsupported_future", version: v };
  return { kind: "known", version: v, isCurrent: v === CURRENT_ANALYSIS_VERSION };
}

