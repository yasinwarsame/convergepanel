/**
 * Quality INC-1..3 local integration — the three additive fields coexist on one generated record and are independent:
 * the envelope stamp (INC-1), the gate cause (INC-2) and, only with CITATION_NOT_APPLICABLE_ENABLED on, the citation
 * applicability record (INC-3). The flag changes nothing but the trust summary's added key; the gate (incl. its cause)
 * and the stamp are identical with the flag on and off.
 */
import { CURRENT_ANALYSIS_VERSION, classifyAnalysisVersion } from "@/lib/adaptiveSchema/analysisVersion";
import { storedGateCause } from "@/lib/adaptiveSchema/gateCause";
import { parsePersistedLegacyAdaptiveOutput } from "@/lib/adaptiveSchema/persistedOutput";

const raw = (label: string, p: number) => JSON.stringify({ summary: "Synthetic outlook.", scenarios: [{ label, probability: p, narrative: "n", leadingIndicators: ["i"] }], baseRates: ["b"], keyUncertainties: ["u"] });
const RESULTS = [
  { modelId: "chatgpt", status: "ok", rawText: raw("Base", 0.5), latencyMs: 1 },
  { modelId: "claude", status: "ok", rawText: raw("Central", 0.55), latencyMs: 1 },
  { modelId: "grok", status: "ok", rawText: raw("Steady", 0.45), latencyMs: 1 },
];

async function run(flag: boolean) {
  jest.resetModules();
  jest.doMock("@/lib/env", () => ({ ...jest.requireActual("@/lib/env"), ADAPTIVE_VERIFICATION_ENABLED: true }));
  jest.doMock("@/lib/connectors/gemini", () => ({ callGemini: jest.fn().mockResolvedValue({ modelId: "gemini", status: "error", rawText: null, errorMessage: "n/a", latencyMs: 1 }) }));
  jest.doMock("@/lib/adaptiveSchema/citationRollout", () => ({ CITATION_NOT_APPLICABLE_ENABLED: flag }));
  const { finalizeAdaptiveRun } = await import("@/lib/adaptiveSchema/orchestrate");
  const { SCHEMA_REGISTRY } = await import("@/lib/adaptiveSchema/schemaRegistry");
  return (await finalizeAdaptiveRun(SCHEMA_REGISTRY.forecast_speculative, RESULTS as any, "Outlook?", undefined, { queryType: "forecast_speculative", riskLevel: "professional" } as any)) as any;
}

describe("INC-1..3 integration on one forecast record (run-2a1fadbc-shaped: distinct scenario labels)", () => {
  it("flag off: stamp + gate cause present, no citation record; flag on: the same plus the record", async () => {
    const off = await run(false);
    const on = await run(true);
    for (const out of [off, on]) {
      const env = JSON.parse(JSON.stringify(out.persistedLegacyOutput));
      expect(env.analysisVersion).toBe(CURRENT_ANALYSIS_VERSION);
      expect(classifyAnalysisVersion(env)).toEqual({ kind: "known", version: 1, isCurrent: true });
      const parsed = parsePersistedLegacyAdaptiveOutput(env);
      expect(parsed.ok).toBe(true);
      // Distinct labels → single_source rows → low certainty: a stored cause, read back exactly.
      expect(storedGateCause(env.gate)).toEqual({ primary: env.gate.cause, all: env.gate.causes });
      expect(env.gate.causes[0]).toBe(env.gate.cause);
    }
    expect(JSON.parse(JSON.stringify(on.gate))).toEqual(JSON.parse(JSON.stringify(off.gate)));
    expect("citationApplicability" in off.trustSummary).toBe(false);
    expect(on.trustSummary.citationApplicability.overall).toMatchObject({ trust: null, groundingLevel: "unscored", unscoredReason: "citation_not_applicable" });
    const { citationApplicability: _r, ...earlier } = on.trustSummary;
    expect(earlier).toEqual(off.trustSummary);
  });
});
