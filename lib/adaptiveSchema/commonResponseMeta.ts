/**
 * Query-Routing Redesign, Phase 1 — the single shared CommonResponseMeta
 * builder for the 9 active Milestone 2 dedicated schemas, plus the
 * schema-aware source-coverage / human-review / limitation adapters it
 * calls. Exists so this logic is computed once, centrally, rather than
 * reimplemented independently inside nine alignment modules (the
 * non-negotiable rule this phase is built around).
 *
 * Deliberately narrow in scope: this module only reads already-computed
 * schema results (AggregatedX fields each alignment module already
 * produces) — it never re-derives evidence strength, coverage, or
 * disagreement from scratch. The central discipline threaded through every
 * adapter below: requiresHumanReview is never set from model agreement or
 * model count alone, and limitations are concrete, computed statements
 * about THIS result's own completeness — never generic boilerplate.
 */

import "server-only";
import { ModelId, ModelResult } from "@/lib/types";
import { hasAuthoritativeCriteriaProvenance, LEGACY_INFERRED_CRITERIA_LIMITATION, readCriterionProvenance, UNESTABLISHED_CRITERIA_LIMITATION } from "./criterionProvenance";
import {
  AdaptiveModelResult,
  AdaptiveSourceCoverage,
  BiasBlindspotAuditResult,
  CausalExplanationResult,
  ChecklistTaxonomyResult,
  CommonResponseMeta,
  ComparisonMatrixResult,
  DecisionSupportResult,
  DeepResearchResult,
  DefinitionExplanationResult,
  EvidenceReviewListField,
  EvidenceReviewResult,
  OmittedListItem,
  QueryClassification,
  QueryType,
  RankedEnumerationResult,
  ResultSchema,
  StructuredOutputCause,
  StructuredOutputRecordV1,
  StructuredOutputSlotV1,
} from "./types";
import { PersistedAdaptiveSchemaId, SCHEMA_ANSWER_SHAPE } from "./persistedOutput";

/** The union of every schema-specific result shape this builder accepts — one per active Milestone 2 schema. */
export type AdaptiveSchemaResult =
  | RankedEnumerationResult
  | ComparisonMatrixResult
  | DefinitionExplanationResult
  | CausalExplanationResult
  | ChecklistTaxonomyResult
  | DeepResearchResult
  | EvidenceReviewResult
  | BiasBlindspotAuditResult
  | DecisionSupportResult;

// ─── Source coverage adapters ───────────────────────────────────────────

interface CoverageAccumulator {
  supportedUnits: number;
  totalUnits: number;
}

function ratioOf({ supportedUnits, totalUnits }: CoverageAccumulator): AdaptiveSourceCoverage | undefined {
  if (totalUnits === 0) return undefined;
  return { supportedUnits, totalUnits, ratio: supportedUnits / totalUnits };
}

/**
 * Schema-aware unit-level source coverage, using each schema's own real
 * answer units — never a fabricated item-level precision when the
 * underlying result only carries a response-level boolean. Returns
 * `sourceCoverage: undefined` in that case; callers must not zero-fill it.
 */
export function getAdaptiveSourceCoverage(
  schemaId: PersistedAdaptiveSchemaId,
  result: AdaptiveSchemaResult
): { sourceBacked: boolean; sourceCoverage?: AdaptiveSourceCoverage } {
  switch (schemaId) {
    case "ranked_enumeration": {
      const r = result as RankedEnumerationResult;
      const all = [...r.items, ...r.lowConfidenceItems];
      const supportedUnits = all.filter((i) => i.sources && i.sources.length > 0).length;
      const coverage = ratioOf({ supportedUnits, totalUnits: all.length });
      return { sourceBacked: supportedUnits > 0, sourceCoverage: coverage };
    }
    case "comparison_matrix": {
      const r = result as ComparisonMatrixResult;
      const supportedUnits = r.cells.filter((c) => c.sources && c.sources.length > 0).length;
      const coverage = ratioOf({ supportedUnits, totalUnits: r.cells.length });
      return { sourceBacked: supportedUnits > 0, sourceCoverage: coverage };
    }
    case "definition_explanation": {
      const r = result as DefinitionExplanationResult;
      const interpretations = [r.primary, ...r.alternateInterpretations].filter(
        (i): i is NonNullable<typeof i> => !!i
      );
      const supportedUnits = interpretations.filter((i) => i.sources.length > 0).length;
      const coverage = ratioOf({ supportedUnits, totalUnits: interpretations.length });
      return { sourceBacked: r.sourceBacked, sourceCoverage: coverage };
    }
    case "causal_explanation": {
      const r = result as CausalExplanationResult;
      // AggregatedCausalFactor.sourceBacked is itself an approximation (no
      // per-factor source list exists at the wire layer) — reused as-is,
      // not re-derived, since that's the one real signal this schema has.
      const supportedUnits = r.factors.filter((f) => f.sourceBacked).length;
      const coverage = ratioOf({ supportedUnits, totalUnits: r.factors.length });
      return { sourceBacked: r.sourceBacked, sourceCoverage: coverage };
    }
    case "checklist_taxonomy": {
      // No source signal exists at any level for this schema — the wire
      // contract never asked models to cite sources for checklist/taxonomy
      // items (see checklistTaxonomyFields). Honest false, not a guess.
      return { sourceBacked: false, sourceCoverage: undefined };
    }
    case "deep_research": {
      const r = result as DeepResearchResult;
      const all = [...r.findings, ...r.lowConfidenceFindings];
      const supportedUnits = all.filter((f) => f.sourceBacked).length;
      const coverage = ratioOf({ supportedUnits, totalUnits: all.length });
      return { sourceBacked: r.sourceCoverage.findingsWithSources > 0, sourceCoverage: coverage };
    }
    case "evidence_review": {
      const r = result as EvidenceReviewResult;
      // No per-dimension source list exists — only the response-level
      // sourceBacked boolean. Documented limitation, not fabricated precision.
      return { sourceBacked: r.sourceBacked, sourceCoverage: undefined };
    }
    case "bias_blindspot_audit": {
      const r = result as BiasBlindspotAuditResult;
      const { citationCoverage } = r.structuralDiagnostics;
      const coverage =
        citationCoverage.totalModels > 0
          ? { supportedUnits: citationCoverage.modelsWithSources, totalUnits: citationCoverage.totalModels, ratio: citationCoverage.ratio }
          : undefined;
      return { sourceBacked: citationCoverage.modelsWithSources > 0, sourceCoverage: coverage };
    }
    case "decision_support": {
      const r = result as DecisionSupportResult;
      // Assessments carry no per-cell source list (see decisionSupportAlignment.ts) —
      // only the response-level sourceBacked boolean.
      return { sourceBacked: r.sourceBacked, sourceCoverage: undefined };
    }
  }
}

// ─── Human-review adapters ───────────────────────────────────────────────

const HIGH_STAKES_RISK_LEVELS = new Set(["safety_critical", "high_stakes"]);

/**
 * requiresHumanReview is computed from real per-schema signals — never from
 * model agreement/count alone. Each schema's own already-computed fields
 * (evidenceStrength, isAmbiguous, humanReviewNeeded, etc.) are reused
 * directly where they exist, rather than re-derived.
 */
export function getAdaptiveHumanReviewSignals(
  schemaId: PersistedAdaptiveSchemaId,
  classification: QueryClassification,
  result: AdaptiveSchemaResult
): boolean {
  if (HIGH_STAKES_RISK_LEVELS.has(classification.riskLevel)) return true;

  switch (schemaId) {
    case "comparison_matrix": {
      const r = result as ComparisonMatrixResult;
      const totalSubjects = r.subjects.length + r.lowConfidenceSubjects.length;
      // Incomplete comparison data: more than half the subjects the panel
      // raised never reached full confidence.
      return totalSubjects > 0 && r.lowConfidenceSubjects.length / totalSubjects > 0.5;
    }
    case "definition_explanation":
      return (result as DefinitionExplanationResult).isAmbiguous;
    case "causal_explanation": {
      const r = result as CausalExplanationResult;
      return r.disputedInterpretations.length > 0 || r.factors.some((f) => f.evidenceStrength === "contested");
    }
    case "evidence_review": {
      const strength = (result as EvidenceReviewResult).overallStrength;
      return strength === "weak" || strength === "contested";
    }
    case "decision_support":
      // decision_support already computes this honestly (riskLevel,
      // contested recommendation, weak evidence on the recommended option)
      // — reused directly, never recomputed.
      return (result as DecisionSupportResult).humanReviewNeeded;
    case "ranked_enumeration":
    case "checklist_taxonomy":
    case "deep_research":
    case "bias_blindspot_audit":
      return false;
  }
}

// ─── Limitation adapters ─────────────────────────────────────────────────

/** True when an omitted item was grouped under another recorded item, so it is not a group of its own. */
const isGrouped = (item: OmittedListItem) => "duplicateOf" in item && item.duplicateOf !== undefined;

const EVIDENCE_REVIEW_LIST_NAMES: [EvidenceReviewListField, string][] = [
  ["redFlags", "red flags"],
  ["strengths", "strengths"],
  ["applicabilityCaveats", "applicability caveats"],
  ["recommendedChecks", "recommended checks"],
];

/** Concrete, schema-specific statements about THIS result's own completeness/provenance — distinct from a schema's own self-reported uncertainties/caveats content. */
export function getAdaptiveLimitations(schemaId: PersistedAdaptiveSchemaId, result: AdaptiveSchemaResult): string[] {
  const limitations: string[] = [];

  switch (schemaId) {
    case "ranked_enumeration": {
      const r = result as RankedEnumerationResult;
      if (r.shortfallNote) limitations.push(r.shortfallNote);
      if (r.lowConfidenceItems.length > 0) {
        limitations.push(`${r.lowConfidenceItems.length} item${r.lowConfidenceItems.length === 1 ? " is" : "s are"} supported by only 1-2 models.`);
      }
      break;
    }
    case "comparison_matrix": {
      const r = result as ComparisonMatrixResult;
      const totalSubjects = r.subjects.length + r.lowConfidenceSubjects.length;
      const totalAttributes = r.attributes.length + r.lowConfidenceAttributes.length;
      const possibleCells = totalSubjects * totalAttributes;
      const missing = possibleCells - r.cells.length;
      if (possibleCells > 0 && missing > 0) {
        limitations.push(`${missing} comparison cell${missing === 1 ? " had" : "s had"} no supported value.`);
      }
      break;
    }
    case "definition_explanation": {
      const r = result as DefinitionExplanationResult;
      if (r.isAmbiguous) limitations.push("The term has multiple accepted interpretations.");
      break;
    }
    case "causal_explanation": {
      const r = result as CausalExplanationResult;
      if (r.disputedInterpretations.length > 0) {
        limitations.push("The causal picture includes interpretations models disagree on.");
      }
      if (r.unknowns.length > 0) {
        limitations.push(`${r.unknowns.length} aspect${r.unknowns.length === 1 ? "" : "s"} of the causal picture remain unknown.`);
      }
      break;
    }
    case "checklist_taxonomy": {
      const r = result as ChecklistTaxonomyResult;
      if (r.lowConfidenceItems.length > 0) {
        limitations.push(`${r.lowConfidenceItems.length} item${r.lowConfidenceItems.length === 1 ? " is" : "s are"} supported by only 1-2 models.`);
      }
      break;
    }
    case "deep_research": {
      const r = result as DeepResearchResult;
      if (r.evidenceGaps.length > 0) {
        limitations.push(`The research identified ${r.evidenceGaps.length} evidence gap${r.evidenceGaps.length === 1 ? "" : "s"}.`);
      }
      if (r.lowConfidenceFindings.length > 0) {
        limitations.push(`${r.lowConfidenceFindings.length} finding${r.lowConfidenceFindings.length === 1 ? " is" : "s are"} supported by only 1-2 models.`);
      }
      break;
    }
    case "evidence_review": {
      const r = result as EvidenceReviewResult;
      // Quality INC-5: items the lists do not show are counted and disclosed, never silently left out. Similar wordings are
      // grouped, and one group can hold different findings, so a group count is never given as the number of findings.
      // Records without `omittedListItems` (earlier records, or the flag off) read exactly as before.
      const omitted = (field: EvidenceReviewListField) => (r.omittedListItems ?? []).filter((item) => item.textRef.field === field);
      const unrecorded = (field: EvidenceReviewListField) =>
        (r.unrecordedListItems ?? []).filter((u) => u.field === field).reduce((n, u) => n + u.count, 0);
      const groups = (field: EvidenceReviewListField) => r[field].length + omitted(field).filter((item) => !isGrouped(item)).length;
      // Different texts beyond the shown ones; the same text from another model is not a further item.
      const unlisted = (field: EvidenceReviewListField) => {
        const shown = new Set(r[field]);
        return new Set(omitted(field).flatMap((item) => (shown.has(item.text) ? [] : [item.text]))).size;
      };
      const groupCount = groups("redFlags");
      const wordingCount = r.redFlags.length + unlisted("redFlags");
      // Shortened texts can look equal when the originals were not, so they also make the count a minimum.
      const isMinimum = unrecorded("redFlags") > 0 || omitted("redFlags").some((item) => item.originalLength !== undefined);
      if (wordingCount > groupCount) {
        limitations.push(
          `${isMinimum ? "At least " : ""}${wordingCount} differently worded credibility red flags were identified, in ${isMinimum ? "at least " : ""}${groupCount} group${groupCount === 1 ? "" : "s"} of similar wording.`
        );
      } else if (groupCount > 0) {
        limitations.push(`${isMinimum ? "At least " : ""}${groupCount} credibility red flag${groupCount === 1 ? "" : "s"} ${groupCount === 1 ? "was" : "were"} identified.`);
      }
      const notShown = EVIDENCE_REVIEW_LIST_NAMES.flatMap(([field, name]) => (unlisted(field) > 0 ? [`${name}: ${unlisted(field)}`] : []));
      if (notShown.length > 0) {
        limitations.push(`Further items are recorded with the models that wrote them but are not listed in this report (${notShown.join(", ")}).`);
      }
      const grouped = EVIDENCE_REVIEW_LIST_NAMES.reduce((n, [field]) => n + r[field].length + unlisted(field) - groups(field), 0);
      if (grouped > 0) {
        limitations.push(`${grouped} of these ${grouped === 1 ? "was" : "were"} grouped with another item because the wording is similar. Similar wording can still mean something different, or the opposite.`);
      }
      const tooMany = EVIDENCE_REVIEW_LIST_NAMES.flatMap(([field, name]) => (unrecorded(field) > 0 ? [`${name}: ${unrecorded(field)}`] : []));
      if (tooMany.length > 0) {
        limitations.push(`Some items were counted but not recorded, because a model returned more than can be stored (${tooMany.join(", ")}).`);
      }
      break;
    }
    case "bias_blindspot_audit": {
      const r = result as BiasBlindspotAuditResult;
      if (r.attributedBiases.length === 0 && r.biasEmptyReason) {
        limitations.push("No model-specific bias could be confidently attributed for this run.");
      }
      if (r.structuralDiagnostics.homogeneityFlag) {
        limitations.push("Panel agreement was unusually uniform, which is not independent verification.");
      }
      break;
    }
    case "decision_support": {
      const r = result as DecisionSupportResult;
      limitations.push(...r.recommendation.caveats);
      // Item 6A: one shared provenance read (criterionProvenance.ts), never the raw field.
      if (r.criteria.length > 0 && r.criteria.every((c) => readCriterionProvenance(r, c) !== "user")) {
        // Item 6A fail-closed fallback: new results make no claim about where criteria came from.
        limitations.push(hasAuthoritativeCriteriaProvenance(r) ? UNESTABLISHED_CRITERIA_LIMITATION : LEGACY_INFERRED_CRITERIA_LIMITATION);
      }
      break;
    }
  }

  // Exact-string dedup — these are programmatically generated meta
  // statements, not model-authored free text, so fuzzy near-duplicate
  // merging (textSimilarity.ts's job elsewhere) isn't needed here.
  return Array.from(new Set(limitations));
}

// ─── The shared builder ──────────────────────────────────────────────────

export interface BuildCommonResponseMetaArgs {
  schema: ResultSchema;
  classification: QueryClassification;
  /** Raw connector results for every selected model — the honest totalModels/successfulModels/failedModels denominator. */
  modelResults: ModelResult[];
  /** Post-validation adaptive results — the modelsWithUsableOutput signal (connector success is not the same as usable adaptive output). */
  adaptiveResults: AdaptiveModelResult[];
  /** This schema's own finished, aggregated result. */
  schemaResult: AdaptiveSchemaResult;
}

/** The one shared builder every active Milestone 2 schema's finalizeAdaptiveRun branch calls — never reimplemented per-schema. */
export function buildCommonResponseMeta(args: BuildCommonResponseMetaArgs): CommonResponseMeta {
  const { schema, classification, modelResults, adaptiveResults, schemaResult } = args;
  const schemaId = schema.id as PersistedAdaptiveSchemaId;

  const totalModels = modelResults.length;
  const successfulModels = modelResults.filter((r) => r.status === "ok" || r.status === "substituted").length;
  const failedModels = totalModels - successfulModels;
  const modelsWithUsableOutput = adaptiveResults.filter((r) => r.ok && r.data).length;

  const executionStatus: CommonResponseMeta["executionStatus"] =
    modelsWithUsableOutput === 0 ? "failed" : successfulModels === totalModels && modelsWithUsableOutput === totalModels ? "completed" : "partial";

  const { sourceBacked, sourceCoverage } = getAdaptiveSourceCoverage(schemaId, schemaResult);
  const requiresHumanReview = getAdaptiveHumanReviewSignals(schemaId, classification, schemaResult);

  const limitations = getAdaptiveLimitations(schemaId, schemaResult);
  const structuredOutput = buildStructuredOutputRecord(modelResults, adaptiveResults);
  if (modelsWithUsableOutput < totalModels) {
    const missing = totalModels - modelsWithUsableOutput;
    limitations.unshift(
      `${missing} of ${totalModels} selected model${totalModels === 1 ? "" : "s"} did not produce usable structured output.`
    );
  }

  return {
    // Legacy CommonResponseMeta fields (unchanged shape/semantics from Milestone 1) —
    // populated with the closest honest equivalent available at this layer.
    schemaVersion: 1,
    queryType: classification.queryType,
    answerShape: SCHEMA_ANSWER_SHAPE[schemaId],
    dataBasis: "training_prior",
    freshness: classification.freshness,
    riskLevel: classification.riskLevel,
    evidenceQuality: "not_applicable",
    uncertainties: [],
    blindSpots: [],
    humanReviewNeeded: requiresHumanReview,
    generatedAt: new Date().toISOString(),

    // Phase 1 execution-metadata fields.
    schemaId: schema.id as QueryType,
    routingKind: "active",
    totalModels,
    successfulModels,
    failedModels,
    modelsWithUsableOutput,
    sourceBacked,
    sourceCoverage,
    limitations: Array.from(new Set(limitations)),
    executionStatus,
    ...(structuredOutput ? { structuredOutput } : {}),
  };
}

/**
 * Item 7A: the per-slot completeness record, or undefined when every selected slot produced complete structured output
 * (nothing unavailable, nothing salvaged, nothing shortened by a word or item cap). Slot i is modelResults[i]; its validated result is
 * adaptiveResults[i] when present (orchestrate.ts maps one to one) — a missing one is "unavailable". Field keys and
 * counts only.
 */
export function buildStructuredOutputRecord(modelResults: ModelResult[], adaptiveResults: AdaptiveModelResult[]): StructuredOutputRecordV1 | undefined {
  const slots: StructuredOutputSlotV1[] = modelResults.map((m, i) => {
    const r = adaptiveResults[i];
    const call: StructuredOutputSlotV1["call"] = m.status === "ok" || m.status === "substituted" ? "completed" : "failed";
    const usable = !!r && r.modelId === m.modelId && r.ok && !!r.data;
    if (!usable) {
      const cause = structuredOutputCause(m, r && r.modelId === m.modelId ? r : undefined, "unavailable", true);
      return { modelId: m.modelId, call, result: "unavailable", ...(cause ? { cause } : {}) };
    }
    const invalidFields = r.invalidFields && r.invalidFields.length > 0 ? [...r.invalidFields] : undefined;
    const droppedItems = r.droppedItems && Object.keys(r.droppedItems).length > 0 ? { ...r.droppedItems } : undefined;
    const itemsOverLimit = r.itemsOverLimit && Object.keys(r.itemsOverLimit).length > 0 ? { ...r.itemsOverLimit } : undefined;
    const shortenedFields = r.truncatedFields && r.truncatedFields.length > 0 ? Array.from(new Set(r.truncatedFields)) : undefined;
    const result: StructuredOutputSlotV1["result"] = invalidFields || droppedItems || itemsOverLimit || shortenedFields ? "partial" : "complete";
    const cause = structuredOutputCause(m, r, result, !!(invalidFields || droppedItems));
    return {
      modelId: m.modelId,
      call,
      result,
      ...(invalidFields ? { invalidFields } : {}),
      ...(droppedItems ? { droppedItems } : {}),
      ...(itemsOverLimit ? { itemsOverLimit } : {}),
      ...(shortenedFields ? { shortenedFields } : {}),
      ...(cause ? { cause } : {}),
    };
  });
  const degraded = slots.some((s) => s.result !== "complete");
  return degraded ? { version: 1, slots } : undefined;
}

/** Distinct models contributing across a set of adaptive results — a small shared helper several call sites need, not schema-specific. */
export function distinctContributingModels(adaptiveResults: AdaptiveModelResult[]): ModelId[] {
  return Array.from(new Set(adaptiveResults.filter((r) => r.ok).map((r) => r.modelId)));
}

/**
 * Item 7B (D1, corrected after review R1): why a non-complete slot was not complete, from provider-reported evidence
 * about the response the slot actually ADOPTED — never the discarded first attempt.
 *
 * Adopted response: when the single adaptive retry was adopted ("adopted_full" / "adopted_partial"), the slot shows the
 * retry's response; otherwise the first attempt stands. An output-budget repair is only ever adopted after its provider
 * reported a normal finish (D3), so an adopted repair is never described as truncated. A validation retry's own
 * termination reason is not carried here, so it is "unknown" rather than guessed.
 *
 * "output_budget_exhausted" is recorded only when the standing first attempt itself reported the budget stop AND left
 * nothing usable — a parsed (closed) answer was not cut by the budget, so a partial slot never carries it. A partial slot
 * shortened only by a schema word or item cap carries no cause (by design, a separate Item 7A disclosure).
 *
 * Connector status is the only source of call completion: an empty answer that hit its budget is still a failed call
 * (governance's failedModels and the 7A `call` field are unchanged); its cause says why.
 */
export function structuredOutputCause(
  m: ModelResult,
  r: AdaptiveModelResult | undefined,
  result: StructuredOutputSlotV1["result"],
  validationEvidence: boolean
): StructuredOutputCause | undefined {
  if (result === "complete") return undefined;
  if (result === "partial" && !validationEvidence) return undefined;
  if (r?.retryOutcome === "adopted_full" || r?.retryOutcome === "adopted_partial") {
    return m.status === "ok" && m.terminationReason === "output_budget" ? "validation_failure" : "unknown";
  }
  if (m.status !== "substituted" && m.terminationReason === "output_budget") return result === "unavailable" ? "output_budget_exhausted" : "unknown";
  if (m.status !== "ok" && m.status !== "substituted") return "provider_failure";
  if (m.status === "ok" && m.terminationReason === "natural") return "validation_failure";
  return "unknown";
}
