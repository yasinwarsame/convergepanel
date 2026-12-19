"use client";

import { use } from "react";
import PersonalReviewDetail from "@/components/personalReview/PersonalReviewDetail";

// NX16: a Client Component cannot be async; Next 16 passes `params` as a Promise, unwrapped with React `use()`.
export default function ReviewDetailPage({ params: paramsPromise }: { params: Promise<{ runId: string }> }) {
  const params = use(paramsPromise);
  return <PersonalReviewDetail runId={params.runId} />;
}
