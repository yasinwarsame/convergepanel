/**
 * Quality INC-3 — web / PDF / DOCX / JSON source-grounding parity through the REAL deriveSourceGrounding.
 *
 * Replaces two earlier specs: the pin-blocked one (every surface still showed the earlier label) and the simulation of
 * the proposed change (citationExportParityProposed.spec.ts). The owner frozen-file exception of 2026-12-22 applied that
 * change to reportSummary.ts, so nothing about the derivation is mocked here.
 */
// The PDF composer is walked as an element tree, exactly as lib/pdf/__tests__/AdaptiveResearchDocument.spec.tsx does.
jest.mock("@react-pdf/renderer", () => ({
  Document: "DOCUMENT",
  Page: "PAGE",
  View: "VIEW",
  Text: "TEXT",
  StyleSheet: { create: (styles: unknown) => styles },
  renderToBuffer: jest.fn(),
}));
import { buildAdaptiveTrustSummary } from "@/lib/adaptiveSchema/trustSummary";
import { withCitationApplicability } from "@/lib/adaptiveSchema/citationApplicability";
import { SOURCE_GROUNDING_LABELS } from "@/lib/adaptiveSchema/reportSummary";
import { TRUST_FIXTURES, schemaOf, type TrustFixture } from "./fixtures/citationTrustFixtures";
import { exportLabels, exportRecordFor, groundingLabelsOnEverySurface, labelsOf, renderEverySurface, renderExports } from "./fixtures/citationParityHarness";

/** The label each fixture showed before INC-3, written out (not derived), so a change to the derivation cannot move it. */
const EARLIER_LABEL: Record<string, string> = {
  "(a) forecast_speculative — schema has no sourceable field": "Strong",
  "(a) procedural — schema has no sourceable field": "Strong",
  "(a) medical_health — schema has no sourceable field (citation weight 0.45)": "Strong",
  "(d) financial_valuation — every metric names a source (FA-2.3)": "Strong",
  "(c) financial_valuation — weak: some metrics name a source": "Strong",
  "(b) financial_valuation — applicable fields, no source named": "Strong",
  "partial applicability — one financial response returned no metric": "Strong",
  "(d) factual_lookup — answer with a source (FA-2.4)": "Strong",
  "(b) factual_lookup — answer without a source": "Moderate",
  "all responses failed to parse": "Weak",
};
const CASES = TRUST_FIXTURES.map((f) => [f.name, f] as const);
const everywhere = (label: string) => ({ web: label, pdf: label, docx: label, json: label });
const summaries = (f: TrustFixture) => {
  const legacy = buildAdaptiveTrustSummary(schemaOf(f.schemaId), f.results, f.rows);
  return { legacy, flagOn: withCitationApplicability(schemaOf(f.schemaId), f.results, legacy) };
};

describe("INC-3 parity on the real consumers", () => {
  it.each(CASES)("flag on — %s: all four surfaces show the record's level", async (_n, f) => {
    const expected = f.expectedGrounding === "unscored" ? "Not scored" : SOURCE_GROUNDING_LABELS[f.expectedGrounding];
    expect(await groundingLabelsOnEverySurface(f.schemaId, f.results, summaries(f).flagOn)).toEqual(everywhere(expected));
  });

  it.each(CASES)("flag off / legacy — %s: all four surfaces keep the earlier label", async (_n, f) => {
    expect(await groundingLabelsOnEverySurface(f.schemaId, f.results, summaries(f).legacy)).toEqual(everywhere(EARLIER_LABEL[f.name]));
  });

  it.each(CASES)("flag on vs off — %s: only the grounding label (and the additive JSON record) differs", async (_n, f) => {
    const { legacy, flagOn } = summaries(f);
    const off = await renderEverySurface(f.schemaId, f.results, legacy);
    const on = await renderEverySurface(f.schemaId, f.results, flagOn);
    const same = labelsOf(on).web === labelsOf(off).web;
    expect(same).toBe(f.expectedGrounding !== "unscored");
    const GROUNDING = /(source grounding\s*)(Not scored|Strong|Moderate|Weak)/gi;
    for (const k of ["pdfText", "docx"] as const) expect(on[k].replace(GROUNDING, "$1<level>")).toBe(off[k].replace(GROUNDING, "$1<level>"));
    // (The PDF element tree is not compared here: its component props carry the input record itself. Its text is, above.)
    if (same) expect(on.web).toBe(off.web);
    const jsonOn = JSON.parse(JSON.stringify(on.json));
    const jsonOff = JSON.parse(JSON.stringify(off.json));
    expect(jsonOn.panel.sourceGrounding.level).toBe(f.expectedGrounding);
    jsonOn.panel.sourceGrounding = jsonOff.panel.sourceGrounding;
    const removed: unknown[] = [];
    const drop = (v: any): void => {
      if (!v || typeof v !== "object") return;
      if ("citationApplicability" in v) {
        removed.push(v.citationApplicability);
        delete v.citationApplicability;
      }
      Object.values(v).forEach(drop);
    };
    drop(jsonOn);
    expect(removed).toEqual([JSON.parse(JSON.stringify(flagOn.citationApplicability))]);
    expect(jsonOn).toEqual(jsonOff);
  });

  it("an export stored before INC-3 re-renders with its stored level in every format", async () => {
    for (const f of TRUST_FIXTURES) {
      const stored = JSON.parse(JSON.stringify(exportRecordFor(f.schemaId, f.results, summaries(f).legacy)));
      const l = EARLIER_LABEL[f.name];
      expect(exportLabels(await renderExports(stored))).toEqual({ pdf: l, docx: l, json: l });
    }
  });

  it("missing, weak, supported and not_applicable stay distinct in the exported JSON record", async () => {
    const states = async (prefix: string) => {
      const f = TRUST_FIXTURES.find((x) => x.name.startsWith(prefix))!;
      const out = await renderEverySurface(f.schemaId, f.results, summaries(f).flagOn);
      const json = JSON.parse(JSON.stringify(out.json));
      const found: any[] = [];
      JSON.stringify(json, (k, v) => (k === "citationApplicability" && found.push(v), v));
      expect(found).toHaveLength(1);
      return found[0].perModel.map((m: any) => [m.state, m.citationScore]);
    };
    expect(await states("(b) financial_valuation")).toEqual([["missing", 0], ["missing", 0]]);
    expect(await states("(c) financial_valuation")).toEqual([["weak", 0.25], ["weak", 0.5]]);
    expect(await states("(d) financial_valuation")).toEqual([["supported", 1], ["supported", 1]]);
    expect(await states("(a) medical_health")).toEqual([["not_applicable", null], ["not_applicable", null]]);
  });
});
