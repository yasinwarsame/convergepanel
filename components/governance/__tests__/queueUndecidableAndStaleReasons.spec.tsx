/**
 * Fail-closed presentation in the governance queue:
 *  - a research row with no decidable content reference shows why and offers no decision controls (the server refuses
 *    such a decision anyway);
 *  - after a revision or new content, policy reasons are marked as describing an earlier version.
 */
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn(), replace: jest.fn() }) }));
jest.mock("@/components/AuthProvider", () => ({ useAuth: () => ({ user: null, authReady: false }) }));
jest.mock("@/hooks/useUserPlan", () => ({ useUserPlan: () => ({}) }));
jest.mock("@/lib/firebase/admin", () => ({ adminDb: null }));

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FragmentRow, UNDECIDABLE_REPORT_TEXT, legacyPolicyReasonsNote } from "@/components/governance/GovernanceDashboard";

const EARLIER = legacyPolicyReasonsNote("earlier_version")!;
const UNKNOWN = legacyPolicyReasonsNote("unknown")!;

const noop = () => {};
const REF = { profile: "rrc-v1/legacy-review", algorithm: "sha256", digest: "a".repeat(64) };
function html(row: Record<string, unknown>): string {
  return renderToStaticMarkup(
    createElement("table", null, createElement("tbody", null,
      createElement(FragmentRow as never, {
        row: { runId: "r1", collection: "runs", userId: "owner", question: "Q", governanceStatus: "needs_review", governanceReasons: ["Low agreement"], createdAt: "2026-12-01T00:00:00.000Z", ...row },
        chip: { wrap: "", label: "Review" }, mh: { text: "", cls: "", title: "" }, ev: { text: "", cls: "" },
        exp: true, firstReason: "Low agreement", more: "", consensusColor: () => "", expanded: new Set<string>(), setExpanded: noop,
        reviewBusyKey: null, onApprove: noop, onBlock: noop, onChanges: noop,
      } as never)
    ))
  ).replace(/&#x27;/g, "'");
}

it("a decidable research row offers the decision controls and no undecidable notice", () => {
  const h = html({ reviewContent: REF, reviewBinding: "none" });
  expect(h).toContain('title="Approve"');
  expect(h).not.toContain(UNDECIDABLE_REPORT_TEXT);
});

it.each([null, undefined])("a research row without a reference (%p) shows why and offers no decision controls", (ref) => {
  const h = html({ reviewContent: ref, reviewBinding: "none" });
  expect(h).toContain(UNDECIDABLE_REPORT_TEXT);
  expect(h).not.toContain('title="Approve"');
  expect(h).not.toContain('title="Block"');
  expect(h).not.toContain('title="Request changes"');
});

it("verification rows are unaffected (no research reference exists for them)", () => {
  const h = html({ collection: "verifications", reviewContent: undefined });
  expect(h).toContain('title="Approve"');
});

it("reasons evaluated against an earlier version are marked as such (from the server's reasons binding)", () => {
  const h = html({ reviewContent: REF, reviewBinding: "current", governanceReasonsBinding: "earlier_version" });
  expect(h).toContain(EARLIER);
  expect(h).toContain("(earlier version)");
  expect(h).toContain("Low agreement");
});

it("reasons whose evaluated version was not recorded say so, without the earlier-version marker", () => {
  const h = html({ reviewContent: REF, reviewBinding: "none", governanceReasonsBinding: "unknown" });
  expect(h).toContain(UNKNOWN);
  expect(h).not.toContain("(earlier version)");
});

it("reasons evaluated against the current version carry no note, whatever the decision binding", () => {
  for (const b of ["none", "current", "unbound", "content_changed"]) {
    const h = html({ reviewContent: REF, reviewBinding: b, governanceReasonsBinding: "current" });
    expect(h).not.toContain(EARLIER);
    expect(h).not.toContain(UNKNOWN);
    expect(h).not.toContain("(earlier version)");
  }
});

it("compatibility: a research row from a response without the three additive fields fails safe (no decision, no stale-reasons claim)", () => {
  const h = html({ reviewContent: undefined, reviewBinding: undefined, governanceReasonsBinding: undefined });
  expect(h).toContain(UNDECIDABLE_REPORT_TEXT);
  expect(h).not.toContain('title="Approve"');
  expect(h).not.toContain(EARLIER);
  expect(h).not.toContain(UNKNOWN);
});

describe("queue status chip for an automated status evaluated on an earlier version", () => {
  const { queueStatusChip } = require("@/components/governance/GovernanceDashboard");
  it.each([
    // the queue route sends the server's version state with every research row; the chip labels from it.
    [{ governanceStatus: "approved", collection: "runs", reviewBinding: "none", governanceReasonsBinding: "earlier_version", governanceVersionState: "superseded" }, "Not approved for this version"],
    [{ governanceStatus: "blocked", collection: "runs", reviewBinding: "none", governanceReasonsBinding: "earlier_version", governanceVersionState: "superseded" }, "Blocked (earlier version)"],
    [{ governanceStatus: "approved", collection: "runs", reviewBinding: "none", governanceReasonsBinding: "current", governanceVersionState: "verified" }, "Approved"],
    [{ governanceStatus: "approved", collection: "runs", reviewBinding: "current", governanceReasonsBinding: "earlier_version", governanceVersionState: "verified" }, "Approved"],
    // a row without a version state (the full read failed, an older payload) is never "Approved".
    [{ governanceStatus: "approved", collection: "runs", reviewBinding: "none", governanceReasonsBinding: "current" }, "Approval version not verified"],
    [{ governanceStatus: "approved", collection: "runs", reviewBinding: "current" }, "Approval version not verified"],
    [{ governanceStatus: "approved", collection: "runs", reviewBinding: "unbound", governanceVersionState: "unverified" }, "Approval version not verified"],
    [{ governanceStatus: "blocked", collection: "runs" }, "Blocked (version not verified)"],
    [{ governanceStatus: "approved", collection: "verifications" }, "Approved"],
  ])("%p -> %s", (row, label) => {
    expect(queueStatusChip(row).label).toBe(label);
  });
});

describe("queue Actions cell and review modal never show a plain 'Approved' without a verified version", () => {
  it("Actions cell: an approved research row with no version state (no reviewer recorded) shows the version-qualified label", () => {
    const h = html({ governanceStatus: "approved", reviewContent: REF, reviewBinding: "none" });
    expect(h).toContain("<span>Approval version not verified</span>");
    expect(h).not.toContain("<span>Approved</span>");
  });
  it("Actions cell: a superseded approval says so; a verified one is 'Approved'", () => {
    expect(html({ governanceStatus: "approved", reviewContent: REF, reviewBinding: "none", governanceVersionState: "superseded" })).toContain("<span>Not approved for this version</span>");
    expect(html({ governanceStatus: "approved", reviewContent: REF, reviewBinding: "none", governanceVersionState: "verified" })).toContain("<span>Approved</span>");
  });
  it("Actions cell: a reviewed row not verified for this version is qualified", () => {
    const h = html({ governanceStatus: "approved", reviewContent: REF, reviewBinding: "unbound", governanceReviewedAt: "2026-11-01T00:00:00.000Z" });
    expect(h).toContain("not tied to a verified report version");
  });
  it("review modal: the current status of an unverified approval is version-qualified", () => {
    const { ReviewModal } = jest.requireActual("@/components/governance/GovernanceDashboard");
    const row = { runId: "r1", collection: "runs", userId: "owner", question: "Q", governanceStatus: "approved", governanceReasons: [], createdAt: "2026-12-01T00:00:00.000Z", modelHealth: { ok: 2, substituted: 0, failed: 0 }, consensusScore: 80, evidenceQuality: null };
    const m = (extra: Record<string, unknown>) => renderToStaticMarkup(createElement(ReviewModal as never, { mode: "blocked", row: { ...row, ...extra }, onClose: noop, onSubmit: async () => undefined } as never) as never).replace(/<[^>]+>/g, " ");
    expect(m({})).toMatch(/Current status:\s+Approval version not verified/);
    expect(m({ governanceVersionState: "verified" })).toMatch(/Current status:\s+Approved/);
  });
});
