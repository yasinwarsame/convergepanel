import { governanceReviewRequestBody, revisionSynthesisRequestBody } from "@/lib/governance/reviewRequestBodies";

const REF = { profile: "rrc-v1/legacy-review", algorithm: "sha256", digest: "a".repeat(64) };

describe("review decision request body", () => {
  it("a research decision carries the row's content reference unchanged", () => {
    expect(governanceReviewRequestBody({ runId: "r1", collection: "runs", reviewContent: REF }, "approved", "ok")).toEqual({
      runId: "r1", collection: "runs", action: "approved", comment: "ok", reviewedContent: REF,
    });
  });
  it("a research row without a reference sends null (the server refuses), never omits or invents one", () => {
    expect(governanceReviewRequestBody({ runId: "r1", collection: "runs" }, "blocked", "c").reviewedContent).toBeNull();
    expect(governanceReviewRequestBody({ runId: "r1", collection: "runs", reviewContent: null }, "blocked", "c")).toHaveProperty("reviewedContent", null);
  });
  it("claim and video decisions carry no reference (unchanged protocol)", () => {
    expect(governanceReviewRequestBody({ runId: "v1", collection: "verifications", reviewContent: REF }, "approved", "")).not.toHaveProperty("reviewedContent");
    expect(governanceReviewRequestBody({ runId: "v2", collection: "videoVerifications" }, "approved", "")).not.toHaveProperty("reviewedContent");
  });
});

describe("revision request body", () => {
  it("is an explicit revision request with the run's results", () => {
    expect(revisionSynthesisRequestBody("r1", "  Q?  ", [{ modelId: "a", text: "x" }, { modelId: "b", text: "y" }])).toEqual({
      runId: "r1", question: "Q?", results: [{ modelId: "a", text: "x" }, { modelId: "b", text: "y" }], submitRevision: true,
    });
  });
});
