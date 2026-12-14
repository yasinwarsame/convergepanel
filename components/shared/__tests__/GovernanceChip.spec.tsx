/**
 * Phase 5D — regression coverage for the `HistoryGovernanceChip` →
 * `GovernanceChip` extraction (mechanical relocation from `app/page.tsx`).
 * Renders via `react-dom/server`'s `renderToStaticMarkup` (no jsdom),
 * matching this repo's established convention.
 */

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GovernanceChip } from "@/components/shared/GovernanceChip";

function render(status?: "approved" | "needs_review" | "blocked", versionState?: unknown, singleVersionRecord?: boolean): string {
  return renderToStaticMarkup(createElement(GovernanceChip, { status, versionState: versionState as never, singleVersionRecord }));
}

describe("GovernanceChip", () => {
  it("renders nothing for an absent/undefined status — no 'Unknown' badge merely because the component is now shared", () => {
    expect(render(undefined)).toBe("");
  });

  it("approved and verified for this version → 'Approved' label, emerald dot", () => {
    const html = render("approved", "verified");
    expect(html).toContain("Approved");
    expect(html).toContain("bg-emerald-500");
    expect(html).toContain("Governance: Approved");
  });

  it("blocked → 'Blocked' label, red dot", () => {
    const html = render("blocked");
    expect(html).toContain("Blocked");
    expect(html).toContain("bg-red-500");
  });

  it("needs_review → 'Review' label, amber dot", () => {
    const html = render("needs_review");
    expect(html).toContain("Review");
    expect(html).toContain("bg-amber-500");
  });

  it("three statuses produce three genuinely distinct renderings", () => {
    const outputs = new Set([render("approved", "verified"), render("blocked"), render("needs_review")]);
    expect(outputs.size).toBe(3);
  });

  describe("an approval is shown only when verified for this version", () => {
    it.each([undefined, null, "unverified", "", "VERIFIED", "current", 1, {}])("version state %p → 'Approval not verified', never 'Approved' or an emerald dot", (v) => {
      const html = render("approved", v);
      expect(html).toContain(">Approval not verified<");
      expect(html).not.toContain(">Approved<");
      expect(html).not.toContain("Governance: Approved");
      expect(html).not.toContain("bg-emerald-500");
    });
    it("superseded → 'Earlier version approved', worded as not approved for this version", () => {
      const html = render("approved", "superseded");
      expect(html).toContain(">Earlier version approved<");
      expect(html).toContain("Not approved for this version");
      expect(html).not.toContain("bg-emerald-500");
    });
    it("a block is always shown as a block, whatever its version state", () => {
      for (const v of [undefined, "unverified", "superseded", "verified"]) expect(render("blocked", v)).toContain(">Blocked<");
    });
    it("claims and videos (single-version records) show their approval", () => {
      expect(render("approved", undefined, true)).toContain("Governance: Approved");
    });
  });
});
