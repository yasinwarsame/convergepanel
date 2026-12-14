/**
 * The ONE wording of a legacy (System A) governance decision, shared by the governance detail card, the PDF and DOCX
 * exports and the export history list. Pure and client-safe: no imports with runtime effects.
 *
 * Rules: an automated policy result is never worded as a human decision; a human decision not bound to a report version
 * says so; a decision made on an earlier version is never worded as covering this one; when the basis was not recorded
 * (an export snapshot taken before it was), the wording says so and does not claim human review.
 */
export type LegacyStatus = "approved" | "needs_review" | "blocked";
export type LegacyDecidedByLabelInput = "human" | "human_earlier_version" | "policy" | "none" | "unrecorded";
export type LegacyVersionBindingLabelInput = "current" | "not_bound" | "not_current" | null;
export type LegacyLabelTone = "success" | "warning" | "danger" | "neutral";

export const NOT_TIED_TO_VERSION = "approval not tied to a specific report version";

export function legacyDecisionLabel(
  status: LegacyStatus | null,
  decidedBy: LegacyDecidedByLabelInput,
  versionBinding: LegacyVersionBindingLabelInput,
  /**
   * "document" (the default, used by the frozen PDF/DOCX composers): a historical export snapshot carries no
   * recorded basis, and its re-rendering must reproduce the issued file byte for byte, so documents keep the wording they
   * were issued with (which already says the basis was not recorded). Every screen passes "screen", which never words an
   * unrecorded basis as an approval.
   */
  surface: "screen" | "document" = "document"
): { label: string; tone: LegacyLabelTone } {
  if (status === null) return { label: "Not yet evaluated", tone: "neutral" };
  const human = decidedBy === "human";
  if (status === "approved") {
    if (human && versionBinding === "current") return { label: "Approved by a reviewer for this report version", tone: "success" };
    if (human && versionBinding === "not_current") return { label: "A reviewer's approval of an earlier version — not approved for this version", tone: "warning" };
    // the wording for a historical human approval with no version binding.
    if (human) return { label: "Human approval not tied to a verified report version", tone: "warning" };
    // an automated approval evaluated on another version is never presented as approving this one.
    if (decidedBy === "policy" && versionBinding === "not_current") return { label: "An automated approval of an earlier version — not approved for this version", tone: "warning" };
    // an automated approval whose version cannot be established is never worded as covering this version.
    if (decidedBy === "policy" && versionBinding === "not_bound") return { label: "Approved by automated policy — approval version not verified; not confirmed for this report version", tone: "warning" };
    if (decidedBy === "policy") return { label: "Approved by automated policy — no human review", tone: "neutral" };
    // unknown provenance — including every export snapshot taken before provenance was recorded — is never
    // worded as a current approval.
    // a document whose snapshot recorded no basis is a historical
    // Production issuance — it is rendered with the wording it was issued with, so a re-render can reproduce the issued
    // bytes and be checked against the stored issuance hash. This wording is history, never a current-approval claim:
    // current status is presented separately, and a mismatching re-render is served as a disclosed new rendition.
    if (surface === "document" && decidedBy === "unrecorded") return { label: "Reviewed and approved", tone: "success" };
    return { label: "Approval not verified for this report version — approval basis not recorded", tone: "warning" };
  }
  if (status === "blocked") {
    if (human && versionBinding === "current") return { label: "Blocked by a reviewer", tone: "danger" };
    if (human && versionBinding === "not_current") return { label: "Blocked — a reviewer's block on an earlier version remains in force", tone: "danger" };
    if (human) return { label: "Blocked by a reviewer — not tied to a specific report version", tone: "danger" };
    if (decidedBy === "human_earlier_version") return { label: "Blocked — a reviewer's block on an earlier version remains in force", tone: "danger" };
    // The block stays an enforcement hold; no promise is made that this version will be evaluated (plans may not include it).
    if (decidedBy === "policy" && versionBinding === "not_current") return { label: "Blocked — an automated policy block on an earlier version remains in force; it has not been reassessed for this version", tone: "danger" };
    if (decidedBy === "policy" && versionBinding === "not_bound") return { label: "Blocked by automated policy — the report version it was evaluated against is not recorded", tone: "danger" };
    if (decidedBy === "policy") return { label: "Blocked by policy", tone: "danger" };
    if (surface === "document" && decidedBy === "unrecorded") return { label: "Blocked by policy", tone: "danger" }; // issued wording (see above)
    return { label: "Blocked — basis not recorded", tone: "danger" };
  }
  if (human && versionBinding === "current") return { label: "Changes requested by a reviewer", tone: "warning" };
  if (human && versionBinding === "not_current") return { label: "Needs review — a reviewer's request applied to an earlier version", tone: "warning" };
  if (human) return { label: "Changes requested by a reviewer — not tied to a specific report version", tone: "warning" };
  return { label: "Needs review", tone: "warning" };
}

export type LegacyReasonsBindingLabelInput = "current" | "earlier_version" | "unknown";
/** A note shown with stored policy reasons; null when they were evaluated against the current version. */
export function legacyPolicyReasonsNote(binding: LegacyReasonsBindingLabelInput): string | null {
  if (binding === "earlier_version") return "These policy reasons were evaluated against an earlier version of this report and have not been re-evaluated.";
  if (binding === "unknown") return "The report version these policy reasons were evaluated against was not recorded.";
  return null;
}

const SUPERSESSION_REASON_TEXT: Record<string, string> = {
  content_regenerated: "the report was regenerated",
  revision_submitted: "the owner submitted a revised version",
  content_extended: "new report content was added",
};
/** "Previous decision" line for a decision superseded by new content. */
export function previousDecisionText(status: LegacyStatus | null, reason: string | null): string {
  const what = status === "approved" ? "Approval" : status === "blocked" ? "Block" : status === "needs_review" ? "Request for changes" : "Decision";
  const why = reason && SUPERSESSION_REASON_TEXT[reason] ? ` because ${SUPERSESSION_REASON_TEXT[reason]}` : "";
  return `${what} recorded for an earlier version — superseded${why}.`;
}
