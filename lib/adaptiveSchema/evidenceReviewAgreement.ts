/**
 * Quality INC-6 (SC-04, SC-REL-1) — who addressed a point, who agreed, who disagreed, who was uncertain, who did not
 * respond. Addressing is never agreeing: a model counts as agreeing only through its own structured rating.
 *
 * Descriptive only. Nothing here feeds `strength`, `overallStrength`, the gate, certainty or governance (constraint C:
 * agreement never raises certainty). Agreement is about the RATING a model gave; two models giving the same rating may
 * still argue differently (proposition-level agreement is INC-9). Prose is never read.
 */

import { ModelId } from "@/lib/types";
import { CausalEvidenceStrength, OverallDirection, OverallDirectionAgreement, RatingAgreement, StructuredAgreement, UncertainModel } from "./types";

/** The panel behind one result: the distinct models with usable output, out of `attempted`. */
export interface Panel {
  participatingModels: ModelId[];
  /** The attempted-model denominator (`totalModels`). */
  attempted: number;
}

const DIRECTIONS: readonly OverallDirection[] = ["favorable", "unfavorable", "mixed"];
const RATINGS: readonly Exclude<CausalEvidenceStrength, "unknown">[] = ["strong", "moderate", "weak", "contested"];

/**
 * Sorts every model into exactly one position. `statedByModel` holds, per addressing model, every value it stated
 * (its key alone means it addressed the point). A model that contradicts itself is uncertain, never counted for either
 * side. Agreement needs at least two models with the same value; a tie has no agreed value.
 */
function structuredAgreement<T extends string>(panel: Panel, statedByModel: Map<ModelId, unknown[]>, vocabulary: readonly T[]): StructuredAgreement<T> {
  const uncertainModels: UncertainModel[] = [];
  const byValue = new Map<T, ModelId[]>();
  for (const [modelId, stated] of statedByModel) {
    const values = vocabulary.filter((v) => stated.includes(v));
    if (values.length === 1) byValue.set(values[0], [...(byValue.get(values[0]) ?? []), modelId]);
    else uncertainModels.push({ modelId, reason: values.length > 1 ? "conflicting_own_ratings" : stated.includes("unknown") ? "rated_unknown" : "no_rating" });
  }

  const ratings = vocabulary.flatMap((value) => (byValue.has(value) ? [{ value, modelIds: byValue.get(value)! }] : []));
  const rated = ratings.reduce((n, r) => n + r.modelIds.length, 0);
  const top = Math.max(0, ...ratings.map((r) => r.modelIds.length));
  const modal = ratings.filter((r) => r.modelIds.length === top);
  const agreed = top >= 2 && modal.length === 1 ? modal[0] : null;
  const agreeingModels = agreed?.modelIds ?? [];
  const disagreeingModels = rated < 2 ? [] : ratings.filter((r) => r !== agreed).flatMap((r) => r.modelIds);

  return {
    status: rated === 0 ? "unrated" : rated === 1 ? "single_rating" : ratings.length === 1 ? "raters_agree" : "divergent",
    value: agreed?.value ?? null,
    ratings,
    agreeingModels,
    disagreeingModels,
    uncertainModels,
    notAddressingModels: panel.participatingModels.filter((m) => !statedByModel.has(m)),
    counts: {
      attempted: panel.attempted,
      participating: panel.participatingModels.length,
      addressing: statedByModel.size,
      rated,
      agreeing: agreeingModels.length,
      disagreeing: disagreeingModels.length,
      uncertain: uncertainModels.length,
      nonResponding: panel.attempted - panel.participatingModels.length,
    },
  };
}

/** Agreement on one dimension's strength rating, over every item the panel's models filed under that dimension. */
export function dimensionRatingAgreement(panel: Panel, items: { modelId: ModelId; strength?: CausalEvidenceStrength }[]): RatingAgreement {
  const stated = new Map<ModelId, unknown[]>();
  for (const { modelId, strength } of items) stated.set(modelId, [...(stated.get(modelId) ?? []), ...(strength ? [strength] : [])]);
  return structuredAgreement(panel, stated, RATINGS);
}

/**
 * Agreement on the overall direction, from a structured per-model value only. No prompt field asks for one today, so
 * real runs are "unrated"/"unknown"; the direction is never inferred from `overallAssessment`. "contested" means models
 * gave opposite directions, whatever the majority.
 */
export function overallDirectionAgreement(panel: Panel, perModel: { modelId: ModelId; direction?: OverallDirection }[]): OverallDirectionAgreement {
  const { value, status, ...rest } = structuredAgreement(panel, new Map(perModel.map((p) => [p.modelId, p.direction ? [p.direction] : []])), DIRECTIONS);
  const stated = new Set(rest.ratings.map((r) => r.value));
  return { ...rest, direction: value ?? "unknown", status: stated.has("favorable") && stated.has("unfavorable") ? "contested" : status };
}
