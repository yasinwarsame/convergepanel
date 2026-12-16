/**
 * decision attribution on the result-page status line (title AND subtitle), for every status, every server
 * provenance and every viewer shape. Attribution comes only from `governanceDecidedBy` (the server's provenance); the
 * presence or absence of reviewer identity props never decides "reviewer" vs "policy".
 */
import { renderToStaticMarkup } from "react-dom/server";

jest.mock("@/hooks/useUserPlan", () => ({ useUserPlan: () => ({ plan: "pro", governanceAssignedReviewerEmail: null }) }));
jest.mock("next/link", () => ({ __esModule: true, default: ({ children }: { children: unknown }) => children }));

import { OrgGovernanceStatusLine } from "@/components/governance/OrgGovernanceStatusLine";

type P = Parameters<typeof OrgGovernanceStatusLine>[0];
const text = (p: P) => renderToStaticMarkup(<OrgGovernanceStatusLine {...p} />).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
const IDENTITY = { governanceReviewedByUid: "reviewer-uid-1", governanceReviewerEmail: "rev@example.test", governanceReviewedAt: "2026-11-01T00:00:00.000Z", governanceReviewComment: "Checked the sources." };
const HUMAN_CLAIM = /reviewer|Reviewed by|Blocked by rev|Feedback from|rev@|reviewer-uid/i;
const POLICY_CLAIM = /polic|automatic/i;
const UNKNOWN = "Who made this decision is not shown in this view";

describe("owner view (server provenance + identity loaded)", () => {
  it("human approval: reviewer named, never policy", () => {
    const t = text({ status: "approved", governanceDecidedBy: "human", governanceReviewBinding: "current", governanceVersionState: "verified", ...IDENTITY });
    expect(t).toContain("Governance: Approved");
    expect(t).toMatch(/Reviewed by r.*@example\.test/);
    expect(t).toContain("Checked the sources.");
    expect(t).not.toMatch(POLICY_CLAIM);
  });
  it("policy approval: automated, never a reviewer — even if stray identity props are present", () => {
    for (const extra of [{}, IDENTITY]) {
      const t = text({ status: "approved", governanceDecidedBy: "policy", governanceReviewBinding: "none", governanceVersionState: "verified", ...extra });
      expect(t).toContain("Automatically approved by your organization's policy");
      expect(t).not.toMatch(HUMAN_CLAIM);
      expect(t).not.toContain("Checked the sources.");
    }
  });
  it("human block and policy block are distinct", () => {
    const human = text({ status: "blocked", governanceDecidedBy: "human", governanceReviewBinding: "current", ...IDENTITY });
    const policy = text({ status: "blocked", governanceDecidedBy: "policy", governanceReviewBinding: "none" });
    expect(human).toMatch(/Blocked by r.*@example\.test/);
    expect(human).not.toMatch(POLICY_CLAIM);
    expect(policy).toContain("Blocked by your organization's policy");
    expect(policy).not.toMatch(HUMAN_CLAIM);
    expect(policy).not.toContain("A reviewer has flagged");
  });
  it("changes requested (human) vs automated needs_review", () => {
    const human = text({ status: "needs_review", governanceDecidedBy: "human", governanceReviewBinding: "current", ...IDENTITY });
    expect(human).toContain("Governance: Changes Requested");
    expect(human).toMatch(/Feedback from/);
    const auto = text({ status: "needs_review", governanceDecidedBy: "none", governanceReviewBinding: "none" });
    expect(auto).not.toMatch(/Changes Requested|Feedback from|Reviewed by|polic/i);
  });
  it("human decision whose reviewer identity is not shown: still a reviewer's decision, no name invented", () => {
    expect(text({ status: "approved", governanceDecidedBy: "human", governanceReviewBinding: "current" })).toContain("Approved by a reviewer");
    expect(text({ status: "blocked", governanceDecidedBy: "human", governanceReviewBinding: "current" })).toContain("Blocked by a reviewer");
    expect(text({ status: "needs_review", governanceDecidedBy: "human", governanceReviewBinding: "current" })).toContain("Changes requested by a reviewer");
    for (const s of ["approved", "blocked", "needs_review"] as const) expect(text({ status: s, governanceDecidedBy: "human", governanceReviewBinding: "current" })).not.toMatch(POLICY_CLAIM);
  });
});

describe("team member / any viewer the owner-only read does not serve (no provenance)", () => {
  it.each(["approved", "blocked"] as const)("%s: neither reviewer nor policy is claimed; unknown said plainly", (status) => {
    const t = text({ status });
    expect(t).toContain(UNKNOWN);
    expect(t).not.toMatch(POLICY_CLAIM);
    expect(t).not.toMatch(HUMAN_CLAIM);
  });
  it.each(["approved", "blocked", "needs_review"] as const)("%s: reviewer identity props without provenance never produce attribution", (status) => {
    const t = text({ status, ...IDENTITY });
    expect(t).not.toMatch(POLICY_CLAIM);
    expect(t).not.toMatch(/Reviewed by|Blocked by|Feedback from|rev@|reviewer-uid|Checked the sources/);
  });
  it("needs_review: no attribution and no owner-only reviewer-assignment prompt", () => {
    const t = text({ status: "needs_review" });
    expect(t).not.toMatch(/Feedback from|Changes Requested|polic|Assign a reviewer|Your reviewer/i);
  });
});

describe("historical records", () => {
  it("human approval recorded before version binding: reviewer's, not tied to a version, never policy", () => {
    const t = text({ status: "approved", governanceDecidedBy: "human", governanceReviewBinding: "unbound", ...IDENTITY });
    expect(t).toContain("Human approval not tied to a verified report version"); // historical human approval wording
    expect(t).toMatch(/Reviewed by/);
    expect(t).not.toMatch(POLICY_CLAIM);
  });
  it("a reviewer's block on an earlier version (superseded, content changed): stays a block, no policy claim, no stale name", () => {
    const t = text({ status: "blocked", governanceDecidedBy: "human_earlier_version", governanceReviewBinding: "content_changed" });
    expect(t).toContain("Governance: Blocked");
    expect(t).not.toMatch(POLICY_CLAIM);
    expect(t).not.toMatch(/Blocked by|Reviewed by/);
  });
  it("a reviewer's block on an earlier version without a content_changed binding is still not called policy", () => {
    const t = text({ status: "blocked", governanceDecidedBy: "human_earlier_version" });
    expect(t).toContain("A reviewer's block on an earlier version remains in force");
    expect(t).not.toMatch(POLICY_CLAIM);
  });
  it("an approval superseded by new content: no earlier reviewer presented as covering it", () => {
    const t = text({ status: "needs_review", governanceDecidedBy: "none", governanceReviewBinding: "content_changed", ...IDENTITY });
    expect(t).toContain("new review required");
    expect(t).not.toMatch(/Reviewed by|rev@|polic/i);
  });
});

it("no title anywhere in the matrix claims automation or a reviewer without provenance", () => {
  const statuses = ["approved", "blocked", "needs_review"] as const;
  const provs = [undefined, null, "human", "human_earlier_version", "policy", "none"] as const;
  for (const status of statuses)
    for (const decidedBy of provs)
      for (const id of [{}, IDENTITY]) {
        const html = renderToStaticMarkup(<OrgGovernanceStatusLine status={status} governanceDecidedBy={decidedBy as never} {...id} />);
        const title = /<p class="text-sm font-semibold[^"]*">([^<]*)<\/p>/.exec(html)?.[1] ?? "";
        expect(title).not.toMatch(/automatic|polic/i);
        const t = html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'");
        if (decidedBy !== "policy") expect(t).not.toMatch(POLICY_CLAIM);
        if (decidedBy !== "human") expect(t).not.toMatch(/Reviewed by|Blocked by r|Feedback from|rev@example/);
      }
});

describe("an automated decision made on an earlier version of the report", () => {
  it("approved: never titled or worded as an approval of this version", () => {
    const html = renderToStaticMarkup(<OrgGovernanceStatusLine status="approved" governanceDecidedBy="policy" governanceDecisionVersion="not_current" />);
    const title = /<p class="text-sm font-semibold[^"]*">([^<]*)<\/p>/.exec(html)?.[1] ?? "";
    expect(title).toBe("Governance: Not approved for this version");
    const t = text({ status: "approved", governanceDecidedBy: "policy", governanceDecisionVersion: "not_current" });
    expect(t).toContain("An automated approval of an earlier version — this version has not been approved");
    expect(t).not.toContain("Automatically approved by your organization's policy");
  });
  it("blocked: the block stays visible, attributed to policy on an earlier version", () => {
    const t = text({ status: "blocked", governanceDecidedBy: "policy", governanceDecisionVersion: "not_current" });
    expect(t).toContain("Governance: Blocked");
    expect(t).toContain("A policy block on an earlier version remains in force; it has not been reassessed for this version");
    expect(t).not.toMatch(/reviewer/i);
  });
  it("a current automated decision keeps its plain wording", () => {
    expect(text({ status: "approved", governanceDecidedBy: "policy", governanceDecisionVersion: null, governanceVersionState: "verified" })).toContain("Automatically approved by your organization's policy");
    // the same decision without the server's version state is not worded as an approval.
    expect(text({ status: "approved", governanceDecidedBy: "policy", governanceDecisionVersion: null })).toContain("Governance: Approval version not verified");
  });
});
