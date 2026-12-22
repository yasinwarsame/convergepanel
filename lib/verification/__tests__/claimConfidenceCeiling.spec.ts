/**
 * Quality INC-7 (SC-REL-2) — the "High" confidence ceiling of a claim verification.
 *
 * MAIN is the literal output of main 4570b783 for all 56 five-model verdict mixes at high model confidence
 * ([aggregate verdict, score, confidence label, evidence quality, support ratio]). Everything but the label must be
 * reproduced exactly: score and evidence quality are governance inputs.
 */
import { computeClaimVerdict, type ClaimVerdict } from "@/lib/verification/claimVerdict";
import { computeConsensusScoring } from "@/lib/verification/consensusScoring";
import type { ModelVerdict } from "@/lib/verification/parseVerificationJson";

type MainRow = [verdict: string, score: number, label: string, evidenceQuality: string, supportRatio: number];
const MAIN: Record<string, MainRow> = {
  "0A/0P/0I/5U": ["unverifiable", 45, "Medium", "weak", 0],
  "0A/0P/1I/4U": ["unverifiable", 45, "Medium", "weak", 0],
  "0A/0P/2I/3U": ["unverifiable", 45, "Medium", "weak", 0],
  "0A/0P/3I/2U": ["disputed", 52, "Medium", "weak", 0],
  "0A/0P/4I/1U": ["disputed", 52, "Medium", "weak", 0],
  "0A/0P/5I/0U": ["disputed", 52, "Medium", "weak", 0],
  "0A/1P/0I/4U": ["unverifiable", 50, "Medium", "weak", 0.1],
  "0A/1P/1I/3U": ["unverifiable", 50, "Medium", "weak", 0.1],
  "0A/1P/2I/2U": ["disputed", 57, "Medium", "weak", 0.1],
  "0A/1P/3I/1U": ["disputed", 57, "Medium", "weak", 0.1],
  "0A/1P/4I/0U": ["disputed", 57, "Medium", "weak", 0.1],
  "0A/2P/0I/3U": ["partially_true", 74, "High", "weak", 0.2],
  "0A/2P/1I/2U": ["partially_true", 74, "High", "weak", 0.2],
  "0A/2P/2I/1U": ["partially_true", 74, "High", "weak", 0.2],
  "0A/2P/3I/0U": ["partially_true", 74, "High", "weak", 0.2],
  "0A/3P/0I/2U": ["partially_true", 79, "High", "weak", 0.3],
  "0A/3P/1I/1U": ["partially_true", 79, "High", "weak", 0.3],
  "0A/3P/2I/0U": ["partially_true", 79, "High", "weak", 0.3],
  "0A/4P/0I/1U": ["partially_true", 83, "High", "mixed", 0.4],
  "0A/4P/1I/0U": ["partially_true", 83, "High", "mixed", 0.4],
  "0A/5P/0I/0U": ["partially_true", 88, "High", "mixed", 0.5],
  "1A/0P/0I/4U": ["unverifiable", 54, "Medium", "weak", 0.2],
  "1A/0P/1I/3U": ["disputed", 49, "Medium", "weak", 0.2],
  "1A/0P/2I/2U": ["disputed", 49, "Medium", "weak", 0.2],
  "1A/0P/3I/1U": ["disputed", 49, "Medium", "weak", 0.2],
  "1A/0P/4I/0U": ["disputed", 49, "Medium", "weak", 0.2],
  "1A/1P/0I/3U": ["unverifiable", 59, "Medium", "weak", 0.3],
  "1A/1P/1I/2U": ["disputed", 54, "Medium", "weak", 0.3],
  "1A/1P/2I/1U": ["disputed", 54, "Medium", "weak", 0.3],
  "1A/1P/3I/0U": ["disputed", 54, "Medium", "weak", 0.3],
  "1A/2P/0I/2U": ["partially_true", 83, "High", "mixed", 0.4],
  "1A/2P/1I/1U": ["disputed", 58, "Medium", "mixed", 0.4],
  "1A/2P/2I/0U": ["disputed", 58, "Medium", "mixed", 0.4],
  "1A/3P/0I/1U": ["partially_true", 88, "High", "mixed", 0.5],
  "1A/3P/1I/0U": ["disputed", 63, "Medium", "mixed", 0.5],
  "1A/4P/0I/0U": ["partially_true", 92, "High", "mixed", 0.6],
  "2A/0P/0I/3U": ["unverifiable", 63, "Medium", "mixed", 0.4],
  "2A/0P/1I/2U": ["disputed", 58, "Medium", "mixed", 0.4],
  "2A/0P/2I/1U": ["disputed", 58, "Medium", "mixed", 0.4],
  "2A/0P/3I/0U": ["disputed", 58, "Medium", "mixed", 0.4],
  "2A/1P/0I/2U": ["partially_true", 88, "High", "mixed", 0.5],
  "2A/1P/1I/1U": ["disputed", 63, "Medium", "mixed", 0.5],
  "2A/1P/2I/0U": ["disputed", 63, "Medium", "mixed", 0.5],
  "2A/2P/0I/1U": ["partially_true", 92, "High", "mixed", 0.6],
  "2A/2P/1I/0U": ["disputed", 67, "Medium", "mixed", 0.6],
  "2A/3P/0I/0U": ["partially_true", 97, "High", "strong", 0.7],
  "3A/0P/0I/2U": ["partially_true", 92, "High", "mixed", 0.6],
  "3A/0P/1I/1U": ["partially_true", 80, "High", "mixed", 0.6],
  "3A/0P/2I/0U": ["disputed", 67, "Medium", "mixed", 0.6],
  "3A/1P/0I/1U": ["partially_true", 97, "High", "strong", 0.7],
  "3A/1P/1I/0U": ["partially_true", 85, "High", "strong", 0.7],
  "3A/2P/0I/0U": ["partially_true", 100, "High", "strong", 0.8],
  "4A/0P/0I/1U": ["confirmed", 100, "High", "strong", 0.8],
  "4A/0P/1I/0U": ["confirmed", 100, "High", "strong", 0.8],
  "4A/1P/0I/0U": ["confirmed", 100, "High", "strong", 0.9],
  "5A/0P/0I/0U": ["confirmed", 100, "High", "strong", 1],
};

function rows(mix: string) {
  const [a, p, i, u] = mix.split("/").map((s) => parseInt(s, 10));
  const of = (verdict: ModelVerdict, n: number) => Array.from({ length: n }, () => ({ status: "ok" as const, verdict, confidence: "high" as const }));
  return [...of("accurate", a), ...of("partially_accurate", p), ...of("inaccurate", i), ...of("unverifiable", u)];
}
function score(mix: string, evidenceRefCount?: number) {
  const modelRows = rows(mix);
  const aggregateVerdict = computeClaimVerdict(modelRows);
  return { aggregateVerdict, ...computeConsensusScoring({ mode: "verification", modelRows, aggregateVerdict, evidenceRefCount }) };
}
const RANK: Record<string, number> = { Low: 0, Medium: 1, High: 2 };

describe("SC-REL-2: High requires a confirmed verdict (or an undisputed accurate majority with evidence references)", () => {
  it("SC-REL-2.1: 5/5 partially accurate, all high confidence → 88 is no longer High", () => {
    expect(MAIN["0A/5P/0I/0U"].slice(0, 3)).toEqual(["partially_true", 88, "High"]); // main
    const s = score("0A/5P/0I/0U");
    expect([s.aggregateVerdict, s.consensusScore, s.confidenceLabel, s.summary.confidenceLabel]).toEqual(["partially_true", 88, "Medium", "Medium"]);
  });

  it("SC-REL-2.2: 5/5 accurate is unchanged, with and without evidence references", () => {
    for (const refs of [undefined, 0, 5]) {
      const s = score("5A/0P/0I/0U", refs);
      expect([s.aggregateVerdict, s.consensusScore, s.confidenceLabel, s.summary.evidenceQuality, s.summary.supportRatio]).toEqual(["confirmed", 100, "High", "strong", 1]);
    }
  });

  it.each(Object.entries(MAIN))("%s: only the label may differ from main, only downwards, only for a non-confirmed High", (mix, [verdict, mainScore, mainLabel, quality, ratio]) => {
    const s = score(mix);
    expect([s.aggregateVerdict, s.consensusScore, s.summary.overallConsensusScore, s.summary.evidenceQuality, s.summary.supportRatio]).toEqual([verdict, mainScore, mainScore, quality, ratio]);
    expect(s.confidenceLabel).toBe(mainLabel === "High" && verdict !== "confirmed" ? "Medium" : mainLabel);
    expect(s.summary.confidenceLabel).toBe(s.confidenceLabel);
    expect(RANK[s.confidenceLabel]).toBeLessThanOrEqual(RANK[mainLabel]);
  });

  it("the evidence-reference condition: an accurate majority with references may be High; neither half is enough alone", () => {
    expect(score("3A/2P/0I/0U", 1).confidenceLabel).toBe("High");
    expect(score("3A/2P/0I/0U", 0).confidenceLabel).toBe("Medium"); // majority, no references
    expect(score("2A/3P/0I/0U", 1).confidenceLabel).toBe("Medium"); // references, no accurate majority
    expect(score("0A/5P/0I/0U", 5).confidenceLabel).toBe("Medium");
  });

  it("a disputed verdict is never High, even over an accurate majority with references", () => {
    const at = (aggregateVerdict: ClaimVerdict) => computeConsensusScoring({ mode: "verification", modelRows: rows("4A/1P/0I/0U"), aggregateVerdict, evidenceRefCount: 5 });
    expect([at("disputed").consensusScore >= 72, at("disputed").confidenceLabel]).toEqual([true, "Medium"]);
    expect(at("partially_true").confidenceLabel).toBe("High"); // control: the same rows, not disputed
  });

  it("references never raise a label the score does not give", () => {
    for (const mix of Object.keys(MAIN)) expect(RANK[score(mix, 5).confidenceLabel]).toBeLessThanOrEqual(RANK[MAIN[mix][2]]);
  });
});
