/**
 * Presentation helpers shared by the Personal export history
 * (`AdaptiveExportHistorySection`) and the Team export history
 * (`TeamResearchExport`, TEAM_EXPORT_E3). Pure formatting only — no data
 * access, no authority.
 */

import { REPORT_STATUS_LABELS, ReportStatusKind } from "@/lib/adaptiveSchema/reportStatus";
import { legacyDecisionLabel } from "@/lib/governance/legacyDecisionLabels";

export type ExportGovernanceStatusDto =
  | { family: "milestone2"; kind: ReportStatusKind | "superseded"; isOwnerOverride: boolean }
  | {
      family: "legacy";
      status: "approved" | "needs_review" | "blocked" | null;
      approval?: { decidedBy: "human" | "human_earlier_version" | "policy" | "none"; versionBinding: "current" | "not_bound" | "not_current" | null };
    };

export function formatLabel(format: string): string {
  if (format === "pdf") return "PDF";
  if (format === "docx") return "DOCX";
  if (format === "json") return "JSON";
  return format.toUpperCase();
}

export function formatCreatedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function governanceLabel(status: ExportGovernanceStatusDto): string {
  if (status.family === "milestone2") {
    if (status.kind === "superseded") return "Superseded by a newer export";
    const label = REPORT_STATUS_LABELS[status.kind];
    return status.isOwnerOverride ? `Owner override — ${label}` : label;
  }
  // the same wording as the PDF/DOCX cover (never human review for an automated or unrecorded basis).
  return legacyDecisionLabel(status.status ?? null, status.approval?.decidedBy ?? "unrecorded", status.approval?.versionBinding ?? null, "screen").label;
}

/** Streams a fetched file Response to the browser as a download. */
export async function saveResponseAsDownload(res: Response, fallbackFileName: string): Promise<void> {
  const blob = await res.blob();
  const disposition = res.headers.get("Content-Disposition") || "";
  const fileNameMatch = disposition.match(/filename="([^"]+)"/);
  const fileName = fileNameMatch?.[1] || fallbackFileName;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
