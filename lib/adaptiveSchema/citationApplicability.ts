/**
 * Quality INC-3 (FA-2) — citation applicability: a "not applicable" citation component and an "unscored" source
 * grounding for schemas (and responses) with nothing sourceable.
 *
 * THE DEFECT. trustSummary.ts's computeCitationScore returns 1 — a perfect citation mark — whenever a response has no
 * sourceable value (`return 1` when there is nothing to check). For procedural, forecast_speculative,
 * creative_generative, legal_regulatory, medical_health and generic that is EVERY response, so the composite trust
 * score carries a vacuous full citation component (weight 0.1–0.45, config.ts TRUST_WEIGHTS_BY_SCHEMA), and the
 * source-grounding label derived from it (reportSummary.ts deriveSourceGrounding: ≥ 0.6 "Strong") reads "Strong" with
 * zero cited claims (run-2a1fadbc: citation 1 for 5/5 models, overallTrust 1).
 *
 * SCORING SEMANTICS (rule "citation_not_applicable_v1"), per parsed model:
 *   - state "not_applicable": the schema asks for no source (reason schema_has_no_sourceable_fields), or the schema does
 *     but this response returned no sourceable value (reason no_sourceable_values_returned). citationScore null, and
 *     trustScore null: the composite is not computed, because one of its components does not exist.
 *   - state "missing" / "weak" / "supported": sourced / sourceable = 0 / in (0,1) / 1. citationScore and trustScore are
 *     the earlier rule's own values for that model (taken verbatim from the trust summary; nothing re-derived).
 *     "weak" and "supported" measure PRESENCE of a named source only; source quality is not assessed anywhere.
 *   - state "not_evaluated": the response failed to parse. Both scores null (the earlier rule excluded it from the
 *     overall too).
 *
 * OVERALL (denominator behaviour):
 *   - every parsed model applicable → trust = mean of their trustScores over the same denominator as the earlier rule
 *     (all parsed models), i.e. exactly the earlier overallTrust; groundingLevel = its tier (thresholds 0.6 / 0.35,
 *     as deriveSourceGrounding). Identical to the earlier rule by construction.
 *   - any parsed model not applicable → trust null, groundingLevel "unscored", with unscoredReason
 *     "citation_not_applicable" (none applicable) or "partial_citation_applicability" (some). Excluding the
 *     not-applicable models and averaging the rest was rejected: it changes the denominator, and dropping a model can
 *     RAISE the mean (a low-scoring not-applicable model removed) — an inflation the owner safeguard forbids.
 *   - no parsed model → the earlier rule's value is kept unchanged (overallTrust 0, "weak"); that case is outside FA-2.
 *
 * RENORMALISATION — REVIEWED AND NOT ADOPTED for trust or grounding. The package proposed excluding the citation
 * component and renormalising the other two weights. Algebraically, for a model with citation 1 under the earlier
 * rule, renormalised = (T − w_c) / (1 − w_c) ≤ T, so it never exceeds the earlier number; but it turns a score labelled
 * "source grounding" into a pure consistency score, on a different weight basis per schema, so a 0.8 on a forecast
 * would not mean what a 0.8 means on factual_lookup. Grounding cannot be established without any citation, so it is
 * stated as "unscored" with a reason instead of a number with a changed meaning. No weight in config.ts changes (U-1).
 *
 * COMPARABILITY LIMITS. A record scored under this rule is not comparable with a legacy record of the same schema
 * (legacy: vacuous full credit). Within this rule, overall trust is comparable only between runs whose models were all
 * citation-applicable. A missing/weak/supported state says whether a source was NAMED, not whether it is reliable.
 *
 * BOUNDARIES. Reads only the already-built trust summary and the validated responses; never feeds runCertainty, the
 * gate, governance or any alignment (pinned by citationApplicability.spec.ts). Computed only at generation time, when
 * CITATION_NOT_APPLICABLE_ENABLED is on; a stored record without it is never re-derived on read (constraint B).
 */

import type {
  AdaptiveModelResult,
  AdaptiveTrustSummary,
  CitationApplicabilityRecord,
  Metric,
  ModelCitationApplicability,
  ResultSchema,
} from "./types";

/** Same rule as trustSummary.ts's isRealSource (and trustSignals.namesASource): blank, "unknown", "none", "n/a" name no source. */
export function namesSource(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 && normalized !== "unknown" && normalized !== "none" && normalized !== "n/a";
}

/** Whether the schema asks models to source anything at all — the scope computeCitationScore checks. */
export function schemaRequestsSources(schema: Pick<ResultSchema, "id" | "fields">): boolean {
  return schema.id === "factual_lookup" || schema.fields.some((f) => f.type === "metric[]");
}

/** The sourceable values in one parsed response: every metric[] entry's `source`, plus factual_lookup's `source`. */
export function sourceableValues(schema: Pick<ResultSchema, "id" | "fields">, result: AdaptiveModelResult): { total: number; sourced: number } {
  if (!result.ok || !result.data) return { total: 0, sourced: 0 };
  let total = 0;
  let sourced = 0;
  for (const field of schema.fields) {
    if (field.type !== "metric[]") continue;
    const metrics = result.data[field.key];
    if (!Array.isArray(metrics)) continue;
    for (const m of metrics as Metric[]) {
      total += 1;
      if (namesSource(m?.source)) sourced += 1;
    }
  }
  if (schema.id === "factual_lookup") {
    total += 1;
    if (namesSource(result.data["source"])) sourced += 1;
  }
  return { total, sourced };
}

/** The source-grounding tier of a trust value — the same thresholds deriveSourceGrounding applies (0.6 / 0.35). */
export function groundingTier(trust: number): "strong" | "moderate" | "weak" {
  if (trust >= 0.6) return "strong";
  if (trust >= 0.35) return "moderate";
  return "weak";
}

/**
 * Builds the citation_not_applicable_v1 record for an already-built trust summary. Pure: reads `trust`, `schema` and
 * `adaptiveResults`, mutates nothing. `trust.perModel[i]` must describe `adaptiveResults[i]` (buildAdaptiveTrustSummary's
 * own order).
 */
export function buildCitationApplicability(
  schema: Pick<ResultSchema, "id" | "fields">,
  adaptiveResults: AdaptiveModelResult[],
  trust: AdaptiveTrustSummary
): CitationApplicabilityRecord {
  const requests = schemaRequestsSources(schema);
  const perModel: ModelCitationApplicability[] = trust.perModel.map((m, idx) => {
    const result = adaptiveResults[idx];
    const counts = result ? sourceableValues(schema, result) : { total: 0, sourced: 0 };
    const base = { modelId: m.modelId, sourceableValues: counts.total, sourcedValues: counts.sourced };
    if (m.parseHealth === "failed") return { ...base, state: "not_evaluated", citationScore: null, trustScore: null };
    if (!requests) return { ...base, state: "not_applicable", reason: "schema_has_no_sourceable_fields", citationScore: null, trustScore: null };
    if (counts.total === 0) return { ...base, state: "not_applicable", reason: "no_sourceable_values_returned", citationScore: null, trustScore: null };
    const state = counts.sourced === 0 ? "missing" : counts.sourced === counts.total ? "supported" : "weak";
    // The earlier rule's own values for an applicable model: never recomputed here.
    return { ...base, state, citationScore: m.citationScore, trustScore: m.trustScore };
  });

  const parsed = perModel.filter((m) => m.state !== "not_evaluated");
  const notApplicable = parsed.filter((m) => m.state === "not_applicable").length;
  const applicable = parsed.length - notApplicable;
  const counts = { parsedModels: parsed.length, applicableModels: applicable, notApplicableModels: notApplicable };

  let overall: CitationApplicabilityRecord["overall"];
  if (parsed.length === 0) {
    overall = { trust: trust.overallTrust, groundingLevel: groundingTier(trust.overallTrust), ...counts };
  } else if (notApplicable > 0) {
    overall = {
      trust: null,
      groundingLevel: "unscored",
      unscoredReason: applicable === 0 ? "citation_not_applicable" : "partial_citation_applicability",
      ...counts,
    };
  } else {
    overall = { trust: trust.overallTrust, groundingLevel: groundingTier(trust.overallTrust), ...counts };
  }

  return { rule: "citation_not_applicable_v1", schemaRequestsSources: requests, perModel, overall };
}

/**
 * Generation-time attachment, called by orchestrate.ts only when CITATION_NOT_APPLICABLE_ENABLED is on. Returns a new
 * summary: every earlier field byte-identical, plus `citationApplicability`.
 */
export function withCitationApplicability(
  schema: Pick<ResultSchema, "id" | "fields">,
  adaptiveResults: AdaptiveModelResult[],
  trust: AdaptiveTrustSummary
): AdaptiveTrustSummary {
  return { ...trust, citationApplicability: buildCitationApplicability(schema, adaptiveResults, trust) };
}

/**
 * Constraint B (FA-2.5 decided as a note, not re-derivation): the fixed methodology note for a STORED summary that was
 * scored under the earlier rule while its schema asks for no source — its stored grounding label stays as stored, and a
 * reader may show this note beside it. Null for every other summary (scored under this rule, or a schema that asks for
 * sources). Reads the stored summary only; never recomputes a label.
 */
export const LEGACY_VACUOUS_CITATION_NOTE =
  "Scored under an earlier rule: this report type asks for no sources, and that rule gave full citation credit when there was nothing to cite.";

export function legacyCitationMethodologyNote(
  schema: Pick<ResultSchema, "id" | "fields">,
  storedTrust: AdaptiveTrustSummary | null | undefined
): string | null {
  if (!storedTrust || storedTrust.citationApplicability) return null;
  return schemaRequestsSources(schema) ? null : LEGACY_VACUOUS_CITATION_NOTE;
}
