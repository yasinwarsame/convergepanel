/**
 * Request bodies the UI sends for review-integrity actions. Pure and client-safe (no server imports), so the exact
 * protocol is tested; the server re-checks everything and never trusts these values on their own.
 */

/** The content reference a queue row carries (server-computed; see app/api/governance/queue/route.ts). */
export type QueueReviewContentReference = { profile: string; algorithm: string; digest: string } | null | undefined;

/**
 * POST /api/governance/review. A research decision names the report version the reviewer was shown — the reference
 * from the same queue row; a missing reference is sent as null (the server then refuses the decision).
 */
export function governanceReviewRequestBody(
  row: { runId: string; collection: "runs" | "verifications" | "videoVerifications"; reviewContent?: QueueReviewContentReference },
  action: "approved" | "blocked" | "changes_requested",
  comment: string
): Record<string, unknown> {
  return {
    runId: row.runId,
    collection: row.collection,
    action,
    comment,
    ...(row.collection === "runs" ? { reviewedContent: row.reviewContent ?? null } : {}),
  };
}

/** POST /api/synthesize-panel: the owner's explicit "submit a revised version" request after changes were requested. */
export function revisionSynthesisRequestBody(runId: string, question: string, results: Array<{ modelId: string; text: string }>): Record<string, unknown> {
  return { runId, question: question.trim(), results: results.map((r) => ({ modelId: r.modelId, text: r.text })), submitRevision: true };
}
