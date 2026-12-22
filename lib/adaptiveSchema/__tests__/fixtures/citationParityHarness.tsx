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

/** The complete rendered output of each surface: the bar's markup, the PDF element tree, the DOCX text, the JSON export. */
export interface SurfaceOutputs {
  web: string;
  pdfTree: string;
  pdfText: string;
  docx: string;
  json: any;
}

/** One stored legacy-family export record, built by the real snapshot builder. */
export function exportRecordFor(schemaId: QueryType, results: AdaptiveModelResult[], trustSummary: AdaptiveTrustSummary): any {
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
  return {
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
}

/** Renders one export record (freshly built, or one stored earlier) in the three export formats. */
export async function renderExports(record: any): Promise<Omit<SurfaceOutputs, "web">> {
  const tree = AdaptiveResearchDocument({ record });
  return {
    pdfTree: JSON.stringify(tree),
    pdfText: extractPdfElementText(tree),
    docx: await extractDocxText((await renderAdaptiveResearchDocxV1({ ...record, format: "docx" })).bytes),
    json: buildAdaptiveResearchJsonExport({ ...record, format: "json" }),
  };
}

export async function renderEverySurface(schemaId: QueryType, results: AdaptiveModelResult[], trustSummary: AdaptiveTrustSummary): Promise<SurfaceOutputs> {
  const web = renderToStaticMarkup(createElement(TopSummaryBar, { schemaId, results, trustSummary } as any));
  return { web, ...(await renderExports(exportRecordFor(schemaId, results, trustSummary))) };
}

export function exportLabels(out: Omit<SurfaceOutputs, "web">): Omit<SurfaceLabels, "web"> {
  return {
    pdf: labelIn(out.pdfText, "pdf"),
    docx: labelIn(out.docx, "docx"),
    json: SOURCE_GROUNDING_LABELS[out.json.panel.sourceGrounding.level as keyof typeof SOURCE_GROUNDING_LABELS],
  };
}

export function labelsOf(out: SurfaceOutputs): SurfaceLabels {
  return { web: labelIn(out.web.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "), "web"), ...exportLabels(out) };
}

export async function groundingLabelsOnEverySurface(schemaId: QueryType, results: AdaptiveModelResult[], trustSummary: AdaptiveTrustSummary): Promise<SurfaceLabels> {
  return labelsOf(await renderEverySurface(schemaId, results, trustSummary));
}
