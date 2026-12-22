/**
 * Quality INC-6 (SC-04, SC-REL-1) — addressing is not agreeing. All fixture text is synthetic.
 *
 * `beforeInc6` removes exactly the INC-6 fields; what remains is what main 4570b783 returns (also held by the 35933c8
 * golden in phase0AdaptiveDecisionBaseline.spec.tsx), so the negative controls run against it.
 */

import { buildEvidenceReviewResult, extractEvidenceReviewFields, EvidenceReviewFields } from "@/lib/adaptiveSchema/evidenceReviewAlignment";
import { getAdaptiveHumanReviewSignals, getAdaptiveLimitations } from "@/lib/adaptiveSchema/commonResponseMeta";
import { finalizeAdaptiveRun } from "@/lib/adaptiveSchema/orchestrate";
import { parsePersistedAdaptiveOutput } from "@/lib/adaptiveSchema/persistedOutput";
import { deriveConsensusLevel } from "@/lib/adaptiveSchema/reportSummary";
import { SCHEMA_REGISTRY } from "@/lib/adaptiveSchema/schemaRegistry";
import { AggregatedEvidenceDimension, CausalEvidenceStrength, EvidenceReviewResult, OverallDirection } from "@/lib/adaptiveSchema/types";
import { ModelId, ModelResult } from "@/lib/types";

const MODELS = ["chatgpt", "claude", "grok", "perplexity", "gemini"] as ModelId[];
type Rating = CausalEvidenceStrength | undefined;

function model(i: number, dims: [string, Rating][], extra: Partial<EvidenceReviewFields> = {}) {
  return {
    modelId: MODELS[i],
    fields: {
      overallAssessment: "",
      dimensions: dims.map(([dimension, strength], k) => ({ id: `d${k}`, dimension, assessment: `${dimension} note ${i}`, ...(strength ? { strength } : {}) })),
      redFlags: [],
      strengths: [],
      applicabilityCaveats: [],
      recommendedChecks: [],
      sources: [],
      ...extra,
    } as EvidenceReviewFields,
  };
}
/** One shared dimension; `null` = the model responded but did not raise it. */
const shared = (ratings: (Rating | null)[]) => ratings.map((r, i) => model(i, r === null ? [["Funding", undefined]] : [["Sample size", r]]));
const all = (r: EvidenceReviewResult): AggregatedEvidenceDimension[] => [...r.dimensions, ...r.lowConfidenceDimensions];
const sample = (r: EvidenceReviewResult) => all(r).find((d) => d.dimension === "Sample size")!;

function beforeInc6(r: EvidenceReviewResult): EvidenceReviewResult {
  const { participatingModels, nonRespondingModels, overallDirectionAgreement, ...rest } = r;
  const strip = ({ ratingAgreement, ...d }: AggregatedEvidenceDimension) => d;
  return { ...rest, dimensions: r.dimensions.map(strip), lowConfidenceDimensions: r.lowConfidenceDimensions.map(strip) };
}

describe("SC-04 — addressing is counted separately from agreeing", () => {
  it("SC-04.1 (F-ER3): 5 models address one dimension, 3 rate it weak and 2 strong → addressing 5, agreeing 3, disagreeing 2", () => {
    const d = sample(buildEvidenceReviewResult(shared(["weak", "strong", "weak", "strong", "weak"]), 5));
    expect(d.ratingAgreement).toEqual({
      status: "divergent",
      value: "weak",
      ratings: [
        { value: "strong", modelIds: ["claude", "perplexity"] },
        { value: "weak", modelIds: ["chatgpt", "grok", "gemini"] },
      ],
      agreeingModels: ["chatgpt", "grok", "gemini"],
      disagreeingModels: ["claude", "perplexity"],
      uncertainModels: [],
      notAddressingModels: [],
      counts: { attempted: 5, participating: 5, addressing: 5, rated: 5, agreeing: 3, disagreeing: 2, uncertain: 0, nonResponding: 0 },
    });
  });

  it("negative control: without the INC-6 fields (= main) the only count is the coverage, 5, and no 3 exists", () => {
    const d = sample(beforeInc6(buildEvidenceReviewResult(shared(["weak", "strong", "weak", "strong", "weak"]), 5)));
    expect(Object.values(d).filter((v) => typeof v === "number")).toEqual([5, 5, 1]);
  });

  it("SC-04.2: coverage is kept unchanged and equals the addressing count", () => {
    const d = sample(buildEvidenceReviewResult(shared(["weak", "strong", null, "weak"]), 5));
    expect([d.coverageCount, d.contributingModels, d.coverageRatio]).toEqual([3, ["chatgpt", "claude", "perplexity"], 0.6]);
    expect(d.ratingAgreement!.counts.addressing).toBe(3);
  });

  it("a model that only discusses the dimension is uncertain, never agreeing", () => {
    const a = sample(buildEvidenceReviewResult(shared(["weak", "weak", undefined, "unknown"]), 4)).ratingAgreement!;
    expect(a.agreeingModels).toEqual(["chatgpt", "claude"]);
    expect(a.uncertainModels).toEqual([
      { modelId: "grok", reason: "no_rating" },
      { modelId: "perplexity", reason: "rated_unknown" },
    ]);
    expect(a.counts).toMatchObject({ addressing: 4, rated: 2, agreeing: 2, disagreeing: 0, uncertain: 2 });
  });

  it("five models discussing it with no rating at all agree on nothing", () => {
    const a = sample(buildEvidenceReviewResult(shared([undefined, undefined, undefined, undefined, undefined]), 5)).ratingAgreement!;
    expect([a.status, a.value, a.counts.addressing, a.counts.agreeing]).toEqual(["unrated", null, 5, 0]);
  });
});

describe("partial coverage, contradictory and missing responses", () => {
  it("silence is 'not addressing' and a failed model is 'not responding'; neither agrees nor disagrees", () => {
    const r = buildEvidenceReviewResult(shared(["weak", "weak", null]), 5, MODELS);
    const a = sample(r).ratingAgreement!;
    expect(r.participatingModels).toEqual(["chatgpt", "claude", "grok"]);
    expect(r.nonRespondingModels).toEqual(["perplexity", "gemini"]);
    expect(a.notAddressingModels).toEqual(["grok"]);
    expect(a.disagreeingModels).toEqual([]);
    expect(a.counts).toEqual({ attempted: 5, participating: 3, addressing: 2, rated: 2, agreeing: 2, disagreeing: 0, uncertain: 0, nonResponding: 2 });
  });

  it("a model that contradicts itself is uncertain and counts for neither side", () => {
    const input = [model(0, [["Sample size", "weak"], ["Sample size", "strong"]]), model(1, [["Sample size", "weak"]]), model(2, [["Sample size", "weak"]])];
    const a = sample(buildEvidenceReviewResult(input, 3)).ratingAgreement!;
    expect(a.uncertainModels).toEqual([{ modelId: "chatgpt", reason: "conflicting_own_ratings" }]);
    expect(a.agreeingModels).toEqual(["claude", "grok"]);
  });

  it("a model repeating the same rating counts once", () => {
    const input = [model(0, [["Sample size", "weak"], ["Sample size", "weak"]]), model(1, [["Sample size", "strong"]])];
    const a = sample(buildEvidenceReviewResult(input, 2)).ratingAgreement!;
    expect([a.status, a.value, a.agreeingModels, a.disagreeingModels]).toEqual(["divergent", null, [], ["claude", "chatgpt"]]);
  });

  it("SC-REL-1.3: one rating is never agreement", () => {
    const a = sample(buildEvidenceReviewResult(shared(["strong", null, null]), 3)).ratingAgreement!;
    expect([a.status, a.value, a.agreeingModels, a.counts.agreeing]).toEqual(["single_rating", null, [], 0]);
    expect(a.ratings).toEqual([{ value: "strong", modelIds: ["chatgpt"] }]);
  });

  it("a tie has no agreed value, and every rater is in disagreement", () => {
    const a = sample(buildEvidenceReviewResult(shared(["weak", "weak", "strong", "strong"]), 4)).ratingAgreement!;
    expect([a.status, a.value, a.counts.agreeing, a.counts.disagreeing]).toEqual(["divergent", null, 0, 4]);
  });

  it("no usable response at all still names who was asked", () => {
    const r = buildEvidenceReviewResult([], 2, MODELS.slice(0, 2));
    expect([r.participatingModels, r.nonRespondingModels, r.overallDirectionAgreement!.status]).toEqual([[], ["chatgpt", "claude"], "unrated"]);
    expect(r.overallDirectionAgreement!.counts).toMatchObject({ attempted: 2, participating: 0, nonResponding: 2 });
  });
});

describe("SC-REL-1 — overall direction, structured only", () => {
  const directions = (ds: (OverallDirection | undefined)[]) =>
    buildEvidenceReviewResult(ds.map((overallDirection, i) => model(i, [[["Methodology", "Sample size"][i % 2], i % 2 ? "weak" : "moderate"]], { overallAssessment: "Unreliable.", overallDirection })), ds.length).overallDirectionAgreement!;

  it("SC-REL-1.1 (F-ER6): five negative directions with mixed dimension strengths are 5 of 5, not contested", () => {
    const a = directions(Array(5).fill("unfavorable"));
    expect([a.direction, a.status, a.counts.agreeing, a.counts.participating]).toEqual(["unfavorable", "raters_agree", 5, 5]);
  });

  it("SC-REL-1.2: opposite directions are contested and the minority keeps its attribution", () => {
    const a = directions(["unfavorable", "unfavorable", "unfavorable", "favorable"]);
    expect([a.status, a.disagreeingModels]).toEqual(["contested", ["perplexity"]]);
  });

  it("mixed against unfavorable is divergent, not contested; one direction alone is never agreement", () => {
    expect(directions(["unfavorable", "unfavorable", "mixed"]).status).toBe("divergent");
    const lone = directions(["favorable", undefined, undefined]);
    expect([lone.status, lone.direction, lone.counts.agreeing]).toEqual(["single_rating", "unknown", 0]);
  });

  it("is never inferred from prose, nor read from an unrequested key", () => {
    const data = { overallAssessment: "All of this evidence is clearly negative and unfavorable.", overallDirection: "unfavorable", dimensions: [] };
    const fields = extractEvidenceReviewFields(data);
    expect("overallDirection" in fields).toBe(false);
    const a = buildEvidenceReviewResult(MODELS.map((modelId) => ({ modelId, fields })), 5).overallDirectionAgreement!;
    expect([a.direction, a.status, a.counts.agreeing]).toEqual(["unknown", "unrated", 0]);
  });
});

describe("constraint C and consistency — property over 600 random panels", () => {
  const RATINGS: Rating[] = ["strong", "moderate", "weak", "contested", "unknown", undefined];
  const LABELS = ["Sample size", "Funding", "Replication"];
  let seed = 11;
  // mulberry32, fixed seed.
  const rnd = (k: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % k;
  };
  const classification: any = { riskLevel: "professional" };

  /** The strength rules of main 4570b783, restated independently of the builder: first rating per model, unanimity or contested. */
  function strengthOracle(input: ReturnType<typeof shared>, label: string): CausalEvidenceStrength {
    const firsts = input.flatMap((m) => m.fields.dimensions.filter((d) => d.dimension === label && d.strength).slice(0, 1).map((d) => d.strength!));
    const distinct = new Set(firsts);
    return distinct.size === 0 ? "unknown" : distinct.size > 1 ? "contested" : firsts[0];
  }

  it("positions partition the panel, denominators add up, and strength is exactly the earlier rule's", () => {
    const statuses = new Set<string>();
    for (let run = 0; run < 600; run++) {
      const n = 1 + rnd(5);
      const attempted = n + rnd(6 - n);
      const input = MODELS.slice(0, n).map((_, i) =>
        model(i, Array.from({ length: rnd(4) }, () => [LABELS[rnd(3)], RATINGS[rnd(6)]] as [string, Rating]), { overallDirection: ([undefined, "favorable", "unfavorable", "mixed"] as const)[rnd(4)] })
      );
      const r = buildEvidenceReviewResult(input, attempted, MODELS.slice(0, attempted));
      expect([...r.participatingModels!, ...r.nonRespondingModels!]).toEqual(MODELS.slice(0, attempted));

      const strengths = all(r).map((d) => d.strength);
      for (const d of all(r)) {
        expect(d.strength).toBe(strengthOracle(input, d.dimension));
        expect(d.ratingAgreement!.counts.addressing).toBe(d.coverageCount);
      }
      const known = strengths.filter((s) => s !== "unknown");
      expect(r.overallStrength).toBe(known.length === 0 ? "unknown" : new Set(known).size > 1 ? "contested" : known[0]);

      for (const a of [...all(r).map((d) => d.ratingAgreement!), r.overallDirectionAgreement!]) {
        statuses.add(a.status);
        const c = a.counts;
        const lone = a.status === "single_rating" ? a.ratings[0].modelIds : [];
        const positions = [...a.agreeingModels, ...a.disagreeingModels, ...a.uncertainModels.map((u) => u.modelId), ...a.notAddressingModels, ...lone];
        expect(positions.slice().sort()).toEqual(r.participatingModels!.slice().sort());
        expect([c.attempted, c.participating, c.agreeing, c.disagreeing, c.uncertain]).toEqual([attempted, n, a.agreeingModels.length, a.disagreeingModels.length, a.uncertainModels.length]);
        expect(c.addressing).toBe(c.rated + c.uncertain);
        expect(c.participating).toBe(c.addressing + a.notAddressingModels.length);
        expect(c.attempted).toBe(c.participating + c.nonResponding);
        expect(c.agreeing).not.toBe(1);
        if (a.status === "raters_agree") expect(c.agreeing).toBe(c.rated);
      }

      // Everything a reader or the governance path derives is the same with and without the INC-6 fields.
      const before = beforeInc6(r);
      for (const derive of [
        (x: EvidenceReviewResult) => deriveConsensusLevel({ schemaId: "evidence_review", evidenceReview: x }),
        (x: EvidenceReviewResult) => getAdaptiveHumanReviewSignals("evidence_review", classification, x),
        (x: EvidenceReviewResult) => getAdaptiveLimitations("evidence_review", x),
      ])
        expect(derive(r)).toEqual(derive(before));

      // A structured direction moves nothing but its own record.
      const undirected = buildEvidenceReviewResult(input.map((m) => ({ ...m, fields: { ...m.fields, overallDirection: undefined } })), attempted, MODELS.slice(0, attempted));
      expect({ ...undirected, overallDirectionAgreement: null }).toEqual({ ...r, overallDirectionAgreement: null });
    }
    expect([...statuses].sort()).toEqual(["contested", "divergent", "raters_agree", "single_rating", "unrated"]);
  });
});

describe("end to end", () => {
  it("the persisted envelope agrees with meta on who responded, round-trips, and holds no undefined value", async () => {
    const results: ModelResult[] = MODELS.map((modelId, i) =>
      i === 4
        ? { modelId, status: "error", rawText: null, latencyMs: 1 }
        : { modelId, status: "ok", rawText: JSON.stringify(model(i, [["Sample size", i ? "weak" : "strong"]], { overallAssessment: "Weak." }).fields), latencyMs: 1 }
    );
    const classification: any = { queryType: "evidence_review", riskLevel: "professional", rationale: "synthetic", domain: "test", answerShape: "evidence_review_view", confidence: 0.9 };
    const output = await finalizeAdaptiveRun(SCHEMA_REGISTRY.evidence_review, results, "q", undefined, classification);
    const persisted: any = output.persistedOutput!;
    const result: EvidenceReviewResult = persisted.result;
    expect(result.nonRespondingModels).toEqual(["gemini"]);
    expect(result.participatingModels).toHaveLength(persisted.meta.modelsWithUsableOutput);
    expect(sample(result).ratingAgreement!.counts).toMatchObject({ attempted: persisted.meta.totalModels, addressing: 4, agreeing: 3, disagreeing: 1, nonResponding: 1 });
    const noUndefined = (v: unknown): boolean => v !== undefined && (v === null || typeof v !== "object" || Object.values(v as object).every(noUndefined));
    expect(noUndefined(result)).toBe(true);
    const parsed: any = parsePersistedAdaptiveOutput(JSON.parse(JSON.stringify(persisted)));
    expect(parsed.ok).toBe(true);
    expect(parsed.output.result).toEqual(result);
  });

  it("a record made before INC-6 is read as stored, with no agreement invented", () => {
    const legacy = beforeInc6(buildEvidenceReviewResult(shared(["weak", "weak", "weak"]), 3));
    const parsed: any = parsePersistedAdaptiveOutput({ version: 1, schemaId: "evidence_review", answerShape: "evidence_review_view", classification: { queryType: "evidence_review" }, meta: {}, result: legacy, generatedAt: "2026-10-01T12:00:00.000Z" });
    expect(parsed.ok).toBe(true);
    expect(JSON.stringify(parsed.output.result)).toBe(JSON.stringify(legacy));
  });
});
