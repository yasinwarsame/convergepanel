/**
 * Quality INC-3 — every consumer of the source-grounding level and of the trust summary behind it, traced and exercised
 * with an "unscored" run produced by the real pipeline (finalizeAdaptiveRun with the flag on), stored and read back.
 *
 * The last block pins what the frozen-file exception does NOT cover: surfaces that would still print the earlier
 * per-model numbers if the flag were turned on. Those are recorded limitations, not accepted behaviour.
 */
jest.mock("@react-pdf/renderer", () => ({
  Document: "DOCUMENT",
  Page: "PAGE",
  View: "VIEW",
  Text: "TEXT",
  StyleSheet: { create: (styles: unknown) => styles },
  renderToBuffer: jest.fn(),
}));
jest.mock("@/lib/env", () => ({ ...jest.requireActual("@/lib/env"), ADAPTIVE_VERIFICATION_ENABLED: true }));
jest.mock("@/lib/connectors/gemini", () => ({ callGemini: jest.fn().mockResolvedValue({ modelId: "gemini", status: "error", rawText: null, errorMessage: "n/a", latencyMs: 1 }) }));
let mockFlag = true;
jest.mock("@/lib/adaptiveSchema/citationRollout", () => ({
  get CITATION_NOT_APPLICABLE_ENABLED() {
    return mockFlag;
  },
}));

import { execFileSync } from "child_process";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { finalizeAdaptiveRun } from "@/lib/adaptiveSchema/orchestrate";
import { SCHEMA_REGISTRY } from "@/lib/adaptiveSchema/schemaRegistry";
import { SOURCE_GROUNDING_LABELS } from "@/lib/adaptiveSchema/reportSummary";
import { adaptiveResearchJsonExportV1Schema } from "@/lib/adaptiveSchema/jsonExportSchema";
import { sanitizeForFirestore } from "@/lib/firestore/sanitizeForFirestore";
import { adaptPersistedLegacyOutputToPanelPayload } from "@/lib/user/adaptivePersistedOutputAdapter";
import { deriveScope } from "@/lib/governance/reportReview";
import { TrustSummaryTable } from "@/components/adaptive/AdaptiveSynthesisReportView";
import ListView from "@/components/adaptive/ListView";
import { buildTrustSignals } from "@/lib/research/readableReport/trustSignals";
import { READABLE_TRUST_COPY } from "@/lib/research/readableReport/copy";
import { exportRecordFor, labelsOf, renderEverySurface } from "./fixtures/citationParityHarness";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const raw = (label: string) => JSON.stringify({ summary: "Synthetic outlook.", scenarios: [{ label, probability: 0.5, narrative: "n", leadingIndicators: ["i"] }], baseRates: ["b"], keyUncertainties: ["u"] });
const responses = ["chatgpt", "claude"].map((modelId) => ({ modelId, status: "ok", rawText: raw("Base"), latencyMs: 1 }));

async function forecastRun(flag: boolean): Promise<any> {
  mockFlag = flag;
  const classification = { queryType: "forecast_speculative", answerShape: "scenario_tree", riskLevel: "professional" } as any;
  return finalizeAdaptiveRun(SCHEMA_REGISTRY.forecast_speculative, responses as any, "Outlook?", undefined, classification);
}
/** What a reader gets back: sanitized for Firestore, serialized, and passed through the history adapter. */
async function storedRun(flag: boolean) {
  const stored = JSON.parse(JSON.stringify(sanitizeForFirestore((await forecastRun(flag)).persistedLegacyOutput)));
  return { stored, payload: adaptPersistedLegacyOutputToPanelPayload(stored) as any };
}

describe("INC-3 consumer inventory", () => {
  const files = (pattern: string) =>
    execFileSync("git", ["grep", "-lE", pattern, "--", "app", "components", "hooks", "lib"], { encoding: "utf8" })
      .split("\n")
      .filter((f) => f && !/__tests__|__fixtures__/.test(f))
      .sort();

  it("the grounding level is derived and printed in exactly these files (a new consumer must be added to this suite)", () => {
    expect(files("deriveSourceGrounding\\(")).toEqual(["components/adaptive/TopSummaryBar.tsx", "lib/adaptiveSchema/exportSnapshot.ts", "lib/adaptiveSchema/reportSummary.ts"]);
    expect(files("sourceGroundingLevel|SOURCE_GROUNDING_LABELS")).toEqual([
      "components/adaptive/TopSummaryBar.tsx",
      "lib/adaptiveSchema/exportSnapshot.ts",
      "lib/adaptiveSchema/jsonExport.ts",
      "lib/adaptiveSchema/jsonExportSchema.ts",
      "lib/adaptiveSchema/reportSummary.ts",
      "lib/adaptiveSchema/researchExport.ts",
      "lib/docx/AdaptiveResearchDocxDocument.ts",
      "lib/pdf/AdaptiveResearchDocument.tsx",
    ]);
  });

  it("no governance or API module reads the grounding level or a trust number", () => {
    expect(files("deriveSourceGrounding|sourceGroundingLevel|overallTrust|citationScore|trustScore|citationApplicability").filter((f) => /^(app|lib\/governance)\//.test(f))).toEqual([]);
  });
});

describe("INC-3 every grounding consumer shows a generated, stored and reloaded unscored run as Not scored", () => {
  it("flag on: web, PDF, DOCX and JSON after the storage round trip", async () => {
    const { stored, payload } = await storedRun(true);
    expect(stored.trustSummary.citationApplicability.overall).toMatchObject({ trust: null, groundingLevel: "unscored" });
    expect(payload.trustSummary).toEqual(stored.trustSummary);
    const out = await renderEverySurface("forecast_speculative", payload.results, payload.trustSummary);
    expect(labelsOf(out)).toEqual({ web: "Not scored", pdf: "Not scored", docx: "Not scored", json: "Not scored" });
    expect(adaptiveResearchJsonExportV1Schema.safeParse(JSON.parse(JSON.stringify(out.json))).success).toBe(true);
  });

  it("flag off: the same run keeps today's label on every surface and stores no record", async () => {
    const { stored, payload } = await storedRun(false);
    expect("citationApplicability" in stored.trustSummary).toBe(false);
    expect(labelsOf(await renderEverySurface("forecast_speculative", payload.results, payload.trustSummary))).toEqual({ web: "Strong", pdf: "Strong", docx: "Strong", json: "Strong" });
  });

  it("the switch acts at generation only: reading either stored run gives its own label whatever the flag is now", async () => {
    const on = await storedRun(true);
    const off = await storedRun(false);
    for (const now of [true, false]) {
      mockFlag = now;
      const label = (p: any) => SOURCE_GROUNDING_LABELS[exportRecordFor("forecast_speculative", p.results, p.trustSummary).reportSnapshot.sourceGroundingLevel as keyof typeof SOURCE_GROUNDING_LABELS];
      expect([label(on.payload), label(off.payload)]).toEqual(["Not scored", "Strong"]);
    }
  });

  it("governance: the report-review scope is identical for the unscored and the earlier run, and carries no grounding", async () => {
    const run = (legacyAdaptiveOutput: unknown) => ({ legacyAdaptiveOutput, selectedModels: ["chatgpt", "claude"], runDocument: { perModel: [{ status: "ok" }, { status: "ok" }] } });
    const on = deriveScope(run((await storedRun(true)).stored), "forecast_speculative");
    expect(on).toEqual(deriveScope(run((await storedRun(false)).stored), "forecast_speculative"));
    expect(on.consensus).toBe("present");
    expect(JSON.stringify(on)).not.toMatch(/strong|moderate|weak|unscored|grounding/i);
  });
});

describe("INC-3 NOT covered by the exception: what still prints the earlier numbers with the flag on (activation blockers to review)", () => {
  it("AdaptiveSynthesisReportView TrustSummaryTable (pinned, not edited): Citations 100% and Panel reliability for a schema that asks for no source", async () => {
    const { payload } = await storedRun(true);
    const cells = payload.trustSummary.perModel.map((m: any) => m.citationScore);
    expect(cells).toEqual([1, 1]);
    const html = renderToStaticMarkup(createElement(TrustSummaryTable, { trustSummary: payload.trustSummary }));
    expect(text(html)).toContain("Panel reliability: 100%");
    // Column 5 of each row is the citation percentage.
    const rows = html.split("<tr").slice(2).map((r) => r.split("<td").slice(1).map((c) => text(`<td${c}`)));
    expect(rows.map((r) => r[4])).toEqual(["100%", "100%"]);
    expect(text(html)).not.toMatch(/not scored|not applicable/i);
  });

  it("ListView: the per-model trust percentage, which includes the vacuous citation part", async () => {
    const out = await forecastRun(true);
    const html = renderToStaticMarkup(
      createElement(ListView, { schema: SCHEMA_REGISTRY.forecast_speculative, results: out.adaptiveResults, alignedClaims: out.alignedClaims, gate: out.gate, synthesisReport: out.synthesisReport, trustSummary: out.trustSummary })
    );
    expect(text(html)).toMatch(/trust 100%/);
  });

  it("readable layout (its own switch, off): sources read 'not requested'; the behaviour score is the earlier number with its disclosure", async () => {
    const out = await forecastRun(true);
    const signals = buildTrustSignals({ schema: SCHEMA_REGISTRY.forecast_speculative, results: out.adaptiveResults, alignedClaims: out.alignedClaims, gate: out.gate, synthesisReport: out.synthesisReport, trustSummary: out.trustSummary } as any);
    expect(signals.find((s) => s.id === "sources")!.state).toBe("not_requested");
    const behaviour = signals.find((s) => s.id === "behaviour")!;
    expect(behaviour.value).toContain("100%");
    expect(behaviour.details).toContain(READABLE_TRUST_COPY.behaviourCitationNotApplicable);
  });

  it("JSON export: the earlier per-model citationScore 1 is still exported beside the record that says null", async () => {
    const { payload } = await storedRun(true);
    const json = JSON.stringify((await renderEverySurface("forecast_speculative", payload.results, payload.trustSummary)).json);
    expect(json).toContain('"citationScore":1');
    expect(json).toContain('"citationScore":null');
  });
});
