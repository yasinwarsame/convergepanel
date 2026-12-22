/**
 * Quality INC-3 — SIMULATION of the proposed (NOT applied) pinned-file change, as evidence for the owner's frozen-file
 * exception decision. reportSummary.ts is NOT modified on this branch (pinned, blob 3ba976c8). This spec replaces its
 * deriveSourceGrounding, in this test process only, with the exact proposed rule:
 *
 *   if (input.trustSummary.citationApplicability?.overall.groundingLevel === "unscored") return "unscored";
 *   (inserted in the trustSummary branch, before tierFromRatio; the meta branches are untouched)
 *
 * and shows that this one change is sufficient: the classic web bar, the PDF, the DOCX and the JSON export all move
 * together to "Not scored" for the not-applicable fixtures — none falls back to a scored label — while every applicable
 * fixture and every flag-off summary keeps its current label. exportSnapshot.ts, the PDF and DOCX composers and
 * TopSummaryBar need no change (they already map "unscored" → "Not scored" through SOURCE_GROUNDING_LABELS).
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
jest.mock("@/lib/adaptiveSchema/reportSummary", () => {
  const actual = jest.requireActual("@/lib/adaptiveSchema/reportSummary");
  return {
    ...actual,
    deriveSourceGrounding: (input: any) => {
      if (!input.meta?.sourceCoverage && !input.meta && input.trustSummary?.citationApplicability?.overall?.groundingLevel === "unscored") return "unscored";
      return actual.deriveSourceGrounding(input);
    },
  };
});

import { buildAdaptiveTrustSummary } from "@/lib/adaptiveSchema/trustSummary";
import { withCitationApplicability } from "@/lib/adaptiveSchema/citationApplicability";
import { SOURCE_GROUNDING_LABELS } from "@/lib/adaptiveSchema/reportSummary";
import { TRUST_FIXTURES, schemaOf } from "./fixtures/citationTrustFixtures";
import { groundingLabelsOnEverySurface } from "./fixtures/citationParityHarness";

const actual = jest.requireActual("@/lib/adaptiveSchema/reportSummary");

describe("INC-3 parity with the proposed deriveSourceGrounding exception (simulated)", () => {
  it.each(TRUST_FIXTURES.map((f) => [f.name, f] as const))("%s: all four surfaces show the record's level", async (_n, f) => {
    const schema = schemaOf(f.schemaId);
    const legacy = buildAdaptiveTrustSummary(schema, f.results, f.rows);
    const flagOn = withCitationApplicability(schema, f.results, legacy);
    const labels = await groundingLabelsOnEverySurface(f.schemaId, f.results, flagOn);
    const expected = SOURCE_GROUNDING_LABELS[f.expectedGrounding];
    expect(labels).toEqual({ web: expected, pdf: expected, docx: expected, json: expected });
    if (f.expectedGrounding === "unscored") expect(expected).toBe("Not scored");
    // Flag off (no record): byte-for-byte today's label on every surface.
    const earlier = SOURCE_GROUNDING_LABELS[actual.deriveSourceGrounding({ trustSummary: legacy })];
    expect(await groundingLabelsOnEverySurface(f.schemaId, f.results, legacy)).toEqual({ web: earlier, pdf: earlier, docx: earlier, json: earlier });
  });
});
