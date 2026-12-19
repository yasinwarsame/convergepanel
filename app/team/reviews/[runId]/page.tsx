"use client";

/**
 * Adaptive review detail (read-only) — Query-Routing Redesign, Phase 2A,
 * Step 7, Part E1.
 */

import { use } from "react";
import AdaptiveReviewDetail from "@/components/teamGovernance/AdaptiveReviewDetail";

// NX16: a Client Component cannot be async; Next 16 passes `params` as a Promise, unwrapped with React `use()`.
export default function TeamReviewDetailPage({ params: paramsPromise }: { params: Promise<{ runId: string }> }) {
  const params = use(paramsPromise);
  return <AdaptiveReviewDetail runId={params.runId} />;
}
