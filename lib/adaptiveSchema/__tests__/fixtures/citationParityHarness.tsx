/**
 * Quality INC-3 — web / PDF / DOCX / JSON source-grounding label extraction for one stored legacy-family record.
 * Every surface is rendered by its REAL code path: the classic web TopSummaryBar (renderToStaticMarkup), the PDF
 * composer's element tree (extractPdfElementText), the real DOCX package (extractDocxText) and the JSON export builder.
 * The export record is built from buildExportSnapshot — the same snapshot every export route freezes.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import TopSummaryBar from "@/components/adaptive/TopSummaryBar";
import { buildExportSnapshot } from "@/lib/adaptiveSchema/exportSnapshot";
import { buildAdaptiveResearchJsonExport } from "@/lib/adaptiveSchema/jsonExport";
import { AdaptiveResearchDocument } from "@/lib/pdf/AdaptiveResearchDocument";
import { renderAdaptiveResearchDocxV1 } from "@/lib/docx/renderAdaptiveResearchDocx";
import { extractPdfElementText } from "@/lib/pdf/__tests__/testUtils";
import { extractDocxText } from "@/lib/docx/__tests__/testUtils";
import { SOURCE_GROUNDING_LABELS } from "@/lib/adaptiveSchema/reportSummary";
import type { AdaptiveModelResult, AdaptiveTrustSummary, QueryType } from "@/lib/adaptiveSchema/types";

/** DOCX renders field labels upper-cased ("SOURCE GROUNDING"); the label match is case-insensitive, the value is exact. */
const LABEL_RE = new RegExp(`[Ss][Oo][Uu][Rr][Cc][Ee] [Gg][Rr][Oo][Uu][Nn][Dd][Ii][Nn][Gg]\\s*(${Object.values(SOURCE_GROUNDING_LABELS).join("|")})`);

function labelIn(text: string, surface: string): string {
  const m = LABEL_RE.exec(text);
  if (!m) throw new Error(`${surface}: no "Source grounding" label found`);
  return m[1];
}

export interface SurfaceLabels {
  web: string;
  pdf: string;
  docx: string;
  /** JSON carries the level, mapped through the same label table the PDF/DOCX use. */
  json: string;
}

export async function groundingLabelsOnEverySurface(schemaId: QueryType, results: AdaptiveModelResult[], trustSummary: AdaptiveTrustSummary): Promise<SurfaceLabels> {
  const html = renderToStaticMarkup(createElement(TopSummaryBar, { schemaId, results, trustSummary } as any));
  const web = labelIn(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "), "web");

  const output = {
    version: 1,
    schemaId,
    classification: { queryType: schemaId, riskLevel: "professional" },
    generatedAt: "2026-12-22T00:00:00.000Z",
    results,
    alignedClaims: [],
    trustSummary,
  } as any;
  const { reportSnapshot, governanceStatusAtExport, classification } = buildExportSnapshot({
    question: "Synthetic question?",
    selectedModels: results.map((r) => r.modelId),
    runDocument: undefined,
    legacy: { output, governanceStatus: "needs_review", governanceMeta: undefined },
  });
  const record = {
    version: 1,
    exportId: "exp-inc3",
    runId: "run-inc3",
    schemaId,
    schemaFamily: "legacy",
    schemaVersion: 1,
    reportVersion: 1,
    createdAt: "2026-12-22T00:00:00.000Z",
    createdBy: "uid-test",
    format: "pdf",
    artifactStatus: "ready",
    classification,
    governanceStatusAtExport,
    reportSnapshot,
    exportMetadata: {
      exportId: "exp-inc3",
      runId: "run-inc3",
      schemaVersion: 1,
      exportedSections: ["reportSnapshot.legacy"],
      createdAt: "2026-12-22T00:00:00.000Z",
      requestingUser: "uid-test",
      finalReportVersion: 1,
    },
  } as any;
  const pdf = labelIn(extractPdfElementText(AdaptiveResearchDocument({ record })), "pdf");
  const docx = labelIn(await extractDocxText((await renderAdaptiveResearchDocxV1({ ...record, format: "docx" })).bytes), "docx");
  const json = SOURCE_GROUNDING_LABELS[buildAdaptiveResearchJsonExport({ ...record, format: "json" }).panel.sourceGrounding.level];
  return { web, pdf, docx, json };
}
