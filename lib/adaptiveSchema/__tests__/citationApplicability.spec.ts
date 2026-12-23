/**
 * Quality INC-3 (FA-2) — the not-applicable citation component and "unscored" grounding.
 *
 * Proves:
 *   1. U-1: TRUST_WEIGHTS_BY_SCHEMA, GATE_THRESHOLDS unchanged (renormalisation was reviewed and not adopted).
 *   2. The four owner-listed states, each on its own fixture: (a) not_applicable, (b) missing, (c) weak, (d) supported,
 *      plus partial applicability and not_evaluated.
 *   3. FA-2.1 / FA-2.2 NC: forecast_speculative → main gives citation 1 and grounding "strong" (asserted on the
 *      earlier-rule fields, which are kept verbatim); the new record gives citation null and grounding "unscored".
 *   4. FA-2.3 / FA-2.4 PC: financial_valuation 3/3 sourced and factual_lookup with a source are unchanged.
 *   5. Mandatory negative control, as a 2,000-input seeded property: a not-applicable component is never 1.0 and never
 *      contributes; the new overall is either null or exactly the earlier overall; the new grounding is never above the
 *      earlier grounding.
 *   6. Flag off (default): finalizeAdaptiveRun's trust summary is the built summary, unchanged, with no new key. Flag on:
 *      every earlier field, the gate, certainty and aligned rows are identical to flag off (trust never feeds the gate).
 *   7. Legacy (constraint B, FA-2.5 as a note): a stored earlier-rule summary keeps its stored label; the fixed note is
 *      offered only for a schema that asks for no source and only when the record was not scored under the new rule.
 */

import { buildAdaptiveTrustSummary } from "@/lib/adaptiveSchema/trustSummary";
import {
  buildCitationApplicability,
  legacyCitationMethodologyNote,
  LEGACY_VACUOUS_CITATION_NOTE,
  namesSource,
  schemaRequestsSources,
  withCitationApplicability,
} from "@/lib/adaptiveSchema/citationApplicability";
import { CITATION_NOT_APPLICABLE_ENABLED } from "@/lib/adaptiveSchema/citationRollout";
import { GATE_THRESHOLDS, TRUST_WEIGHTS_BY_SCHEMA } from "@/lib/adaptiveSchema/config";
import { deriveSourceGrounding } from "@/lib/adaptiveSchema/reportSummary";
import { namesASource } from "@/lib/research/readableReport/trustSignals";
import { TRUST_FIXTURES, schemaOf } from "./fixtures/citationTrustFixtures";

const RANK: Record<string, number> = { weak: 0, moderate: 1, strong: 2 };

describe("INC-3 U-1 pins", () => {
  it("TRUST_WEIGHTS_BY_SCHEMA and GATE_THRESHOLDS are unchanged", () => {
    expect(TRUST_WEIGHTS_BY_SCHEMA).toEqual({
      factual_lookup: { citation: 0.5, consistency: 0.3, contradiction: 0.2 },
      medical_health: { citation: 0.45, consistency: 0.3, contradiction: 0.25 },
      legal_regulatory: { citation: 0.45, consistency: 0.3, contradiction: 0.25 },
      financial_valuation: { citation: 0.2, consistency: 0.55, contradiction: 0.25 },
      forecast_speculative: { citation: 0.2, consistency: 0.5, contradiction: 0.3 },
      procedural: { citation: 0.15, consistency: 0.55, contradiction: 0.3 },
      contested_empirical: { citation: 0.3, consistency: 0.3, contradiction: 0.4 },
      creative_generative: { citation: 0.1, consistency: 0.4, contradiction: 0.5 },
      generic: { citation: 0.3, consistency: 0.35, contradiction: 0.35 },
    });
    expect(GATE_THRESHOLDS).toEqual({ passMin: 0.7, cautionMin: 0.45, loadBearingTopN: 3 });
  });

  it("the flag is off by default", () => {
    expect(CITATION_NOT_APPLICABLE_ENABLED).toBe(false);
  });

  it("namesSource is the same rule as the readable trustSignals.namesASource (and trustSummary.isRealSource)", () => {
    for (const v of ["10-K", " x ", "", "  ", "unknown", "UNKNOWN", "none", "n/a", "N/A ", null, undefined, 3, {}]) expect([v, namesSource(v)]).toEqual([v, namesASource(v)]);
  });

  it("schemaRequestsSources: exactly factual_lookup and the metric[] schemas", () => {
    const requesting = Object.keys(TRUST_WEIGHTS_BY_SCHEMA).filter((id) => schemaRequestsSources(schemaOf(id as any)));
    expect(requesting.sort()).toEqual(["contested_empirical", "factual_lookup", "financial_valuation"]);
  });
});

describe("INC-3 citation states per fixture", () => {
  it.each(TRUST_FIXTURES.map((f) => [f.name, f] as const))("%s", (_name, f) => {
    const schema = schemaOf(f.schemaId);
    const legacy = buildAdaptiveTrustSummary(schema, f.results, f.rows);
    const record = buildCitationApplicability(schema, f.results, legacy);
    expect(record.rule).toBe("citation_not_applicable_v1");
    expect(record.perModel.map((m) => m.state)).toEqual(f.expectedStates);
    expect(record.overall.groundingLevel).toBe(f.expectedGrounding);
    for (const [i, m] of record.perModel.entries()) {
      if (m.state === "not_applicable" || m.state === "not_evaluated") {
        expect(m.citationScore).toBeNull();
        expect(m.trustScore).toBeNull();
      } else {
        // Applicable: the earlier rule's own values, verbatim.
        expect(m.citationScore).toBe(legacy.perModel[i].citationScore);
        expect(m.trustScore).toBe(legacy.perModel[i].trustScore);
        expect(m.citationScore).toBe(m.sourcedValues / m.sourceableValues);
        if (m.state === "missing") expect(m.citationScore).toBe(0);
        if (m.state === "supported") expect(m.citationScore).toBe(1);
        if (m.state === "weak") expect(m.citationScore! > 0 && m.citationScore! < 1).toBe(true);
      }
      if (m.state === "not_applicable") expect(m.reason).toBe(record.schemaRequestsSources ? "no_sourceable_values_returned" : "schema_has_no_sourceable_fields");
      else expect("reason" in m).toBe(false);
    }
    if (record.overall.groundingLevel === "unscored") {
      expect(record.overall.trust).toBeNull();
      expect(record.overall.unscoredReason).toBe(record.overall.applicableModels === 0 ? "citation_not_applicable" : "partial_citation_applicability");
    } else {
      expect(record.overall.trust).toBe(legacy.overallTrust);
      expect(record.overall.groundingLevel).toBe(deriveSourceGrounding({ trustSummary: legacy }));
      expect("unscoredReason" in record.overall).toBe(false);
    }
  });

  it("(a) vs (b) are distinguished in an applicable schema: no metric returned is not_applicable, unsourced metrics are missing", () => {
    const f = TRUST_FIXTURES.find((x) => x.name.startsWith("partial applicability"))!;
    const rec = buildCitationApplicability(schemaOf(f.schemaId), f.results, buildAdaptiveTrustSummary(schemaOf(f.schemaId), f.results, f.rows));
    expect(rec.perModel[1]).toMatchObject({ state: "not_applicable", reason: "no_sourceable_values_returned", sourceableValues: 0 });
    expect(rec.overall).toMatchObject({ trust: null, groundingLevel: "unscored", unscoredReason: "partial_citation_applicability", parsedModels: 2, applicableModels: 1, notApplicableModels: 1 });
  });
});

describe("INC-3 FA-2.1 / FA-2.2 (NC on main) and FA-2.3 / FA-2.4 (PC)", () => {
  const forecast = TRUST_FIXTURES[0];

  it("FA-2.1: forecast — the earlier rule gives citation 1 (the defect, kept verbatim in the earlier fields); the record gives null", () => {
    const legacy = buildAdaptiveTrustSummary(schemaOf("forecast_speculative"), forecast.results, forecast.rows);
    expect(legacy.perModel.map((m) => m.citationScore)).toEqual([1, 1, 1]);
    expect(legacy.overallTrust).toBe(1);
    const rec = buildCitationApplicability(schemaOf("forecast_speculative"), forecast.results, legacy);
    expect(rec.perModel.map((m) => m.citationScore)).toEqual([null, null, null]);
  });

  it("FA-2.2: forecast — the earlier derivation reads 'strong'; the record reads 'unscored', never 'strong'", () => {
    const legacy = buildAdaptiveTrustSummary(schemaOf("forecast_speculative"), forecast.results, forecast.rows);
    expect(deriveSourceGrounding({ trustSummary: legacy })).toBe("strong");
    expect(buildCitationApplicability(schemaOf("forecast_speculative"), forecast.results, legacy).overall).toMatchObject({
      trust: null,
      groundingLevel: "unscored",
      unscoredReason: "citation_not_applicable",
    });
  });

  it("FA-2.3 / FA-2.4: financial 3/3 sourced and factual with a source — score 1, grounding unchanged", () => {
    for (const name of ["(d) financial_valuation", "(d) factual_lookup"]) {
      const f = TRUST_FIXTURES.find((x) => x.name.startsWith(name))!;
      const legacy = buildAdaptiveTrustSummary(schemaOf(f.schemaId), f.results, f.rows);
      const rec = buildCitationApplicability(schemaOf(f.schemaId), f.results, legacy);
      expect(rec.perModel.every((m) => m.citationScore === 1)).toBe(true);
      expect(rec.overall.trust).toBe(legacy.overallTrust);
      expect(rec.overall.groundingLevel).toBe(deriveSourceGrounding({ trustSummary: legacy }));
    }
  });
});

/** mulberry32 — deterministic, seedable (no Math.random). */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("INC-3 mandatory negative control (seeded property, 2,000 panels)", () => {
  const SCHEMAS = Object.keys(TRUST_WEIGHTS_BY_SCHEMA);
  const SOURCES = ["10-K", "Atlas", "", "unknown", "none", "n/a", null];
  const MODELS = ["chatgpt", "claude", "grok", "perplexity", "gemini"];

  function randomPanel(rand: () => number) {
    const schemaId = SCHEMAS[Math.floor(rand() * SCHEMAS.length)] as any;
    const schema = schemaOf(schemaId);
    const n = 1 + Math.floor(rand() * 5);
    const results = Array.from({ length: n }, (_, i) => {
      const modelId = MODELS[i];
      const roll = rand();
      if (roll < 0.1) return { modelId, schemaId, ok: false, parseError: "x" } as any;
      const data: Record<string, unknown> = {};
      for (const f of schema.fields) {
        if (f.type === "metric[]") data[f.key] = Array.from({ length: Math.floor(rand() * 4) }, (_, k) => ({ label: `m${k}`, value: k, source: SOURCES[Math.floor(rand() * SOURCES.length)] }));
      }
      if (schemaId === "factual_lookup") {
        data.answer = "A";
        const s = SOURCES[Math.floor(rand() * SOURCES.length)];
        if (s !== null) data.source = s;
      }
      if (roll < 0.2) return { modelId, schemaId, ok: true, data, truncatedFields: ["x"] } as any;
      return { modelId, schemaId, ok: true, data } as any;
    });
    return { schema, results };
  }

  it("not-applicable never scores 1.0 nor contributes; overall is null or the earlier value; grounding never rises", () => {
    const rand = mulberry32(0xfa2);
    let unscored = 0;
    let scored = 0;
    let notApplicableSeen = 0;
    let vacuousLegacyOnes = 0;
    for (let i = 0; i < 2000; i++) {
      const { schema, results } = randomPanel(rand);
      const legacy = buildAdaptiveTrustSummary(schema, results, []);
      const rec = buildCitationApplicability(schema, results, legacy);
      for (const [k, m] of rec.perModel.entries()) {
        if (m.state === "not_applicable") {
          notApplicableSeen += 1;
          expect(m.citationScore).toBeNull();
          expect(m.trustScore).toBeNull();
          if (legacy.perModel[k].citationScore === 1) vacuousLegacyOnes += 1;
        }
        if (m.citationScore === 1) expect(m.state).toBe("supported");
      }
      const anyNa = rec.perModel.some((m) => m.state === "not_applicable");
      if (anyNa) {
        expect(rec.overall.trust).toBeNull();
        expect(rec.overall.groundingLevel).toBe("unscored");
        unscored += 1;
      } else {
        expect(rec.overall.trust).toBe(legacy.overallTrust);
        expect(RANK[rec.overall.groundingLevel]).toBeLessThanOrEqual(RANK[deriveSourceGrounding({ trustSummary: legacy })]);
        scored += 1;
      }
      // The displayed level (the real deriveSourceGrounding) is the record's: unscored, or exactly the earlier label.
      expect(deriveSourceGrounding({ trustSummary: withCitationApplicability(schema, results, legacy) })).toBe(anyNa ? "unscored" : deriveSourceGrounding({ trustSummary: legacy }));
      // The earlier fields are never touched.
      expect(withCitationApplicability(schema, results, legacy)).toEqual({ ...legacy, citationApplicability: rec });
    }
    // Non-vacuity: both branches and the vacuous-1 defect itself occur in the sample.
    expect(unscored).toBeGreaterThan(100);
    expect(scored).toBeGreaterThan(100);
    expect(notApplicableSeen).toBeGreaterThan(100);
    expect(vacuousLegacyOnes).toBe(notApplicableSeen);
  });
});

describe("INC-3 flag off / on through finalizeAdaptiveRun", () => {
  const raw = (label: string) => JSON.stringify({ summary: "Synthetic outlook.", scenarios: [{ label, probability: 0.5, narrative: "n", leadingIndicators: ["i"] }], baseRates: ["b"], keyUncertainties: ["u"] });
  const results = [
    { modelId: "chatgpt", status: "ok", rawText: raw("Base"), latencyMs: 1 },
    { modelId: "claude", status: "ok", rawText: raw("Base"), latencyMs: 1 },
  ];
  const classification = { queryType: "forecast_speculative", answerShape: "scenario_tree", riskLevel: "professional" } as any;

  async function run(flag: boolean) {
    jest.resetModules();
    jest.doMock("@/lib/env", () => ({ ...jest.requireActual("@/lib/env"), ADAPTIVE_VERIFICATION_ENABLED: true }));
    jest.doMock("@/lib/connectors/gemini", () => ({ callGemini: jest.fn().mockResolvedValue({ modelId: "gemini", status: "error", rawText: null, errorMessage: "n/a", latencyMs: 1 }) }));
    jest.doMock("@/lib/adaptiveSchema/citationRollout", () => ({ CITATION_NOT_APPLICABLE_ENABLED: flag }));
    const { finalizeAdaptiveRun } = await import("@/lib/adaptiveSchema/orchestrate");
    const { SCHEMA_REGISTRY } = await import("@/lib/adaptiveSchema/schemaRegistry");
    const { buildAdaptiveTrustSummary: build } = await import("@/lib/adaptiveSchema/trustSummary");
    const out: any = await finalizeAdaptiveRun(SCHEMA_REGISTRY.forecast_speculative, results as any, "Outlook?", undefined, classification);
    return { out, built: build(SCHEMA_REGISTRY.forecast_speculative, out.adaptiveResults, out.alignedClaims) };
  }
  const strip = (x: any) => JSON.parse(JSON.stringify(x, (k, v) => (k === "generatedAt" ? "<t>" : v)));

  it("off: the trust summary is exactly the built summary — no new key, live and persisted", async () => {
    const { out, built } = await run(false);
    expect(out.trustSummary).toEqual(built);
    expect("citationApplicability" in out.trustSummary).toBe(false);
    expect("citationApplicability" in out.persistedLegacyOutput.trustSummary).toBe(false);
  });

  it("on: earlier fields, gate, certainty, rows and synthesis identical to off; the record is added (live and persisted)", async () => {
    const off = await run(false);
    const on = await run(true);
    const { citationApplicability, ...earlier } = on.out.trustSummary;
    expect(earlier).toEqual(off.out.trustSummary);
    expect(citationApplicability.overall).toMatchObject({ trust: null, groundingLevel: "unscored", unscoredReason: "citation_not_applicable" });
    expect(on.out.persistedLegacyOutput.trustSummary).toBe(on.out.trustSummary);
    // Trust never feeds the gate, certainty or alignment.
    expect(strip(on.out.gate)).toEqual(strip(off.out.gate));
    expect(strip(on.out.alignedClaims)).toEqual(strip(off.out.alignedClaims));
    expect(strip(on.out.synthesisReport)).toEqual(strip(off.out.synthesisReport));
    const { trustSummary: _a, persistedLegacyOutput: _b, ...restOn } = on.out;
    const { trustSummary: _c, persistedLegacyOutput: _d, ...restOff } = off.out;
    expect(strip(restOn)).toEqual(strip(restOff));
  });
});

describe("INC-3 legacy records (constraint B; FA-2.5 decided as a note, not re-derivation)", () => {
  const forecast = TRUST_FIXTURES[0];
  const legacy = () => buildAdaptiveTrustSummary(schemaOf("forecast_speculative"), forecast.results, forecast.rows);

  it("a stored earlier-rule forecast summary keeps its stored label and gets the fixed note", () => {
    const stored = JSON.parse(JSON.stringify(legacy()));
    expect(deriveSourceGrounding({ trustSummary: stored })).toBe("strong");
    expect(legacyCitationMethodologyNote(schemaOf("forecast_speculative"), stored)).toBe(LEGACY_VACUOUS_CITATION_NOTE);
    expect(stored).toEqual(JSON.parse(JSON.stringify(legacy())));
  });

  it("no note for a record scored under the new rule, for a schema that asks for sources, or with no summary", () => {
    const f = TRUST_FIXTURES[0];
    expect(legacyCitationMethodologyNote(schemaOf("forecast_speculative"), withCitationApplicability(schemaOf(f.schemaId), f.results, legacy()))).toBeNull();
    const fin = TRUST_FIXTURES.find((x) => x.name.startsWith("(d) financial_valuation"))!;
    expect(legacyCitationMethodologyNote(schemaOf("financial_valuation"), buildAdaptiveTrustSummary(schemaOf("financial_valuation"), fin.results, []))).toBeNull();
    expect(legacyCitationMethodologyNote(schemaOf("forecast_speculative"), undefined)).toBeNull();
  });
});
