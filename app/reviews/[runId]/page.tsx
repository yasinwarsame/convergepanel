"use client";

import PersonalReviewDetail from "@/components/personalReview/PersonalReviewDetail";

export default async function ReviewDetailPage({ params: paramsPromise }: { params: Promise<{ runId: string }> }) {
  const params = await paramsPromise;
  return <PersonalReviewDetail runId={params.runId} />;
}
