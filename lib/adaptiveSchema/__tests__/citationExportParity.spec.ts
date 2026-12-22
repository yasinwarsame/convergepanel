/**
 * Quality INC-3 — web / export source-grounding parity on the CURRENT (pinned) consumers.
 *
 * For every trust-state fixture, with the flag-on summary (earlier fields + citationApplicability), the classic web
 * label (TopSummaryBar), the PDF, the DOCX and the JSON export carry the SAME label. They agree because all four derive
 * it from reportSummary.ts's deriveSourceGrounding over the stored trust summary.
 *
 * PIN-BLOCKED (recorded, not hidden): deriveSourceGrounding (reportSummary.ts, blob 3ba976c8) is pinned by
 * readableFrozenFiles.spec.ts. Until an owner frozen-file exception lets it read `citationApplicability`, every surface
 * still shows the EARLIER label — for the not-applicable fixtures that is the defect ("Strong"), on web and export
 * alike. The table below states that exactly; citationExportParityProposed.spec.ts shows that the one proposed
 * deriveSourceGrounding change moves all four surfaces together to "Not scored".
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
import { SOURCE_GROUNDING_LABELS, deriveSourceGrounding } from "@/lib/adaptiveSchema/reportSummary";
import { TRUST_FIXTURES, schemaOf } from "./fixtures/citationTrustFixtures";
import { groundingLabelsOnEverySurface } from "./fixtures/citationParityHarness";

describe("INC-3 parity on the current consumers (flag-on summaries)", () => {
  it.each(TRUST_FIXTURES.map((f) => [f.name, f] as const))("%s: web = PDF = DOCX = JSON", async (_n, f) => {
    const schema = schemaOf(f.schemaId);
    const legacy = buildAdaptiveTrustSummary(schema, f.results, f.rows);
    const flagOn = withCitationApplicability(schema, f.results, legacy);
    const labels = await groundingLabelsOnEverySurface(f.schemaId, f.results, flagOn);
    expect(new Set(Object.values(labels)).size).toBe(1);
    // Every surface shows the EARLIER label (pin-blocked); and the flag-off summary renders the same label everywhere.
    const earlier = SOURCE_GROUNDING_LABELS[deriveSourceGrounding({ trustSummary: legacy })];
    expect(labels.web).toBe(earlier);
    expect(await groundingLabelsOnEverySurface(f.schemaId, f.results, legacy)).toEqual(labels);
    // Where the new record differs from what is shown: exactly the not-applicable / partial fixtures.
    const recordLabel = SOURCE_GROUNDING_LABELS[flagOn.citationApplicability!.overall.groundingLevel];
    const pinBlocked = recordLabel !== labels.web;
    expect(pinBlocked).toBe(f.expectedGrounding === "unscored");
  });
});
