/**
 * Reviewer attribution follows the content: an earlier human decision is never presented as covering content that changed
 * after it, and a decision recorded before content binding existed is labelled as not bound to a report version.
 */
import type { JSX } from "react";
import { renderToStaticMarkup } from "react-dom/server";

jest.mock("@/hooks/useUserPlan", () => ({ useUserPlan: () => ({ plan: "pro", governanceAssignedReviewerEmail: null }) }));
jest.mock("next/link", () => ({ __esModule: true, default: ({ children }: { children: unknown }) => children }));

import { OrgGovernanceStatusLine } from "@/components/governance/OrgGovernanceStatusLine";

const text = (el: JSX.Element) => renderToStaticMarkup(el).replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
// a recorded human decision as the owner's governance read reports it — provenance from the server, plus identity.
const human = { governanceDecidedBy: "human" as const, governanceReviewedByUid: "reviewer-uid-1", governanceReviewerEmail: "reviewer@example.test", governanceReviewedAt: "2026-11-01T00:00:00.000Z", governanceReviewComment: "Checked the sources." };

describe.each(["approved", "blocked", "needs_review"] as const)("status %s with a recorded human decision", (status) => {
  it("content_changed: shows 'new review required', with no earlier reviewer attribution or comment", () => {
    const t = text(<OrgGovernanceStatusLine status={status} {...human} governanceReviewBinding="content_changed" />);
    expect(t).toMatch(/[Cc]ontent changed since review(;| —) new review required/);
    expect(t).not.toMatch(/Reviewed by|Blocked by|Feedback from/);
    expect(t).not.toContain("Checked the sources.");
    expect(t).not.toMatch(/Governance: (Approved|Changes Requested)/);
    // A block stays visible as a block; nothing else is presented as decided.
    if (status === "blocked") expect(t).toContain("Governance: Blocked");
    else expect(t).not.toContain("Governance: Blocked");
  });
  it("current: unchanged presentation (attribution and comment shown)", () => {
    const t = text(<OrgGovernanceStatusLine status={status} {...human} governanceReviewBinding="current" />);
    expect(t).toMatch(/Reviewed by|Blocked by|Feedback from/);
    expect(t).toContain("Checked the sources.");
    expect(t).not.toContain("not bound");
  });
  it("unbound: attribution kept, labelled as not bound to a report version", () => {
    const t = text(<OrgGovernanceStatusLine status={status} {...human} governanceReviewBinding="unbound" />);
    expect(t).toMatch(/(Reviewed by|Blocked by|Feedback from) .*review not bound to a specific report version/);
  });
});

it("no binding information (claim/video surfaces — single-version records): presentation exactly as before", () => {
  const t = text(<OrgGovernanceStatusLine status="approved" {...human} singleVersionRecord />);
  expect(t).toContain("Governance: Approved");
  expect(t).toMatch(/Reviewed by/);
  expect(t).not.toContain("not bound");
  expect(t).not.toContain("Content changed");
});

it("a pending new-review state with no current decision still says new review required", () => {
  const t = text(<OrgGovernanceStatusLine status="needs_review" governanceReviewBinding="content_changed" />);
  expect(t).toContain("Content changed since review — new review required");
});

describe("changes requested: not approved for reliance; the owner may submit a revised version", () => {
  const html = (el: JSX.Element) => renderToStaticMarkup(el);
  it.each(["current", "unbound"] as const)("binding %s: the revision control is offered only when the owner action is provided", (binding) => {
    const withAction = html(<OrgGovernanceStatusLine status="needs_review" {...human} governanceReviewBinding={binding} onSubmitRevision={() => undefined} />);
    expect(withAction).toContain("Submit revised version for review");
    expect(text(<OrgGovernanceStatusLine status="needs_review" {...human} governanceReviewBinding={binding} />)).toContain("This version is not approved for reliance.");
    expect(html(<OrgGovernanceStatusLine status="needs_review" {...human} governanceReviewBinding={binding} />)).not.toContain("Submit revised version");
  });
  it.each([
    ["approved", "current"],
    ["blocked", "current"],
    ["needs_review", "content_changed"],
  ] as const)("status %s / binding %s: no revision control", (status, binding) => {
    expect(html(<OrgGovernanceStatusLine status={status} {...human} governanceReviewBinding={binding} onSubmitRevision={() => undefined} />)).not.toContain("Submit revised version");
  });
  it("an automated needs_review (no human decision) offers no revision control", () => {
    expect(html(<OrgGovernanceStatusLine status="needs_review" governanceReviewBinding="none" onSubmitRevision={() => undefined} />)).not.toContain("Submit revised version");
  });
  it("busy and error states are shown", () => {
    const busy = text(<OrgGovernanceStatusLine status="needs_review" {...human} governanceReviewBinding="current" onSubmitRevision={() => undefined} revisionState={{ busy: true, error: null }} />);
    expect(busy).toContain("Submitting revised version");
    const err = text(<OrgGovernanceStatusLine status="needs_review" {...human} governanceReviewBinding="current" onSubmitRevision={() => undefined} revisionState={{ busy: false, error: "Not saved." }} />);
    expect(err).toContain("Not saved.");
  });
});

describe("approval wording on the status line", () => {
  const { createElement } = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const { OrgGovernanceStatusLine } = require("@/components/governance/OrgGovernanceStatusLine");
  const html = (p: Record<string, unknown>) => renderToStaticMarkup(createElement(OrgGovernanceStatusLine, { status: "approved", ...p }));
  it("a reviewer's approval recorded before version binding says it is not tied to a report version", () => {
    expect(html({ governanceDecidedBy: "human", governanceReviewedByUid: "rev-1", governanceReviewBinding: "unbound", governanceVersionState: "unverified" })).toContain("Governance: Human approval not tied to a verified report version");
  });
  it("a bound reviewer approval is plain 'Approved'; with no reviewer recorded the line makes no human-review claim", () => {
    expect(html({ governanceDecidedBy: "human", governanceReviewedByUid: "rev-1", governanceReviewBinding: "current", governanceVersionState: "verified" })).not.toContain("not tied");
    // no version state (first render, a viewer the governance read does not serve, a failed read) is never
    // "Approved".
    const none = html({});
    expect(none).toContain("Governance: Approval version not verified");
    expect(none).not.toContain("Governance: Approved");
    expect(none).not.toMatch(/reviewer|Reviewed and approved/i);
  });
});
