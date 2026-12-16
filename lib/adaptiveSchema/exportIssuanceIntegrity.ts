/**
 * Historical export integrity.
 *
 * Production stores no document bytes for an export: it stores the frozen export snapshot and the SHA-256 of the file as
 * issued (`exportMetadata.fileHash`), and a re-download re-renders from the snapshot. So a re-download is served as THE
 * ORIGINAL only when re-rendering reproduces the issued hash exactly; otherwise it is a NEW RENDITION, marked as such in
 * the file (time + the original hash) and in the response, with its own actual hash. The stored record is never
 * rewritten. Reproduction is established per file by comparing hashes, never assumed per format: measured with the real
 * renderers, JSON reproduced every stored issuance hash tested, most PDFs did but some long PDFs vary from
 * render to render (in Production too), and DOCX packaging never reproduces (`hashReproducible: false`). A file that does
 * not reproduce is served as a disclosed rendition.
 *
 * Current governance status is never written into a historical file: it is served separately (the run's governance
 * read, `governanceVersionState`).
 */
import { createHash } from "crypto";
import type { AdaptiveResearchExportV1 } from "@/lib/adaptiveSchema/researchExport";

export type ExportIssuanceIntegrity = "original_reproduced" | "new_rendition";

export interface RegeneratedExport {
  bytes: Buffer;
  integrity: ExportIssuanceIntegrity;
  /** The issued file's SHA-256 as stored at issuance (never changed); null when none was recorded. */
  originalFileHash: string | null;
  /** SHA-256 of the bytes actually served. */
  servedSha256: string;
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export async function regenerateHistoricalExport(
  record: AdaptiveResearchExportV1,
  render: (r: AdaptiveResearchExportV1) => Promise<{ bytes: Buffer }>,
  nowIso: string = new Date().toISOString()
): Promise<RegeneratedExport> {
  const originalFileHash = typeof record.exportMetadata?.fileHash === "string" && /^[0-9a-f]{64}$/.test(record.exportMetadata.fileHash) ? record.exportMetadata.fileHash : null;
  if (originalFileHash) {
    // Faithful re-render: exactly the issued inputs (no rendition marker, issued wording).
    const faithful = await render(record);
    const h = sha256(faithful.bytes);
    if (h === originalFileHash) return { bytes: faithful.bytes, integrity: "original_reproduced", originalFileHash, servedSha256: h };
  }
  const rendition = await render({ ...record, rendition: { renderedAt: nowIso, originalFileHash } });
  return { bytes: rendition.bytes, integrity: "new_rendition", originalFileHash, servedSha256: sha256(rendition.bytes) };
}

/** Response headers stating what was served (metadata only; the file bytes carry their own marking when a rendition). */
export function exportIntegrityHeaders(r: RegeneratedExport): Record<string, string> {
  return {
    "X-Export-Integrity": r.integrity,
    // the governance status inside ANY historical file (original or rendition) is the decision recorded
    // when the export was issued; the file never asserts current authorization (read the run's governance for that).
    "X-Export-Governance-Status-Basis": "recorded_at_issuance",
    "X-Export-Current-Authorization": "not_asserted",
    "X-Export-Served-Sha256": r.servedSha256,
    ...(r.originalFileHash ? { "X-Export-Original-Sha256": r.originalFileHash } : {}),
  };
}
