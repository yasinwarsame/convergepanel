"use client";

/**
 * Adaptive review detail (read-only) — Query-Routing Redesign, Phase 2A,
 * Step 7, Part E1.
 */

import AdaptiveReviewDetail from "@/components/teamGovernance/AdaptiveReviewDetail";

export default async function TeamReviewDetailPage({ params: paramsPromise }: { params: Promise<{ runId: string }> }) {
  const params = await paramsPromise;
  return <AdaptiveReviewDetail runId={params.runId} />;
}
