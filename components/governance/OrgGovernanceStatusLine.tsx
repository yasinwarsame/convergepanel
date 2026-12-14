"use client";

/**
 * Org governance status for result surfaces (claim + research): policy-aware, reviewer detail.
 */

import type { LegacyDecidedBy, LegacyReviewBinding } from "@/lib/governance/legacyReviewBinding";
import { normalizeGovernanceVersionState, type GovernanceVersionState } from "@/lib/governance/approvalPresentation";
import Link from "next/link";
import { useUserPlan } from "@/hooks/useUserPlan";
import { maskEmail } from "@/lib/utils/maskEmail";

export type OrgGovernanceEvalStatus = "approved" | "needs_review" | "blocked";

function formatGovDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function reviewerDisplay(
  email: string | null | undefined,
  uid: string | null | undefined,
  viewerEmail?: string | null
): string {
  const e = email?.trim();
  if (e) {
    if (e.includes("@")) return maskEmail(e, viewerEmail);
    return e;
  }
  const u = uid?.trim();
  if (u) return u.length > 14 ? `${u.slice(0, 10)}…` : u;
  return "Reviewer";
}

type Shell = { wrap: string; dot: string; title: string; titleClass: string };

export function OrgGovernanceStatusLine(props: {
  status: OrgGovernanceEvalStatus | null | undefined;
  /** Use "dark" on slate-950 claim result cards for readable links. */
  theme?: "light" | "dark";
  governanceReviewedByUid?: string | null;
  governanceReviewerEmail?: string | null;
  governanceReviewedAt?: string | null;
  governanceReviewComment?: string | null;
  /** How the recorded human decision relates to the current report content (research runs). Absent: not evaluated. */
  governanceReviewBinding?: LegacyReviewBinding | null;
  /**
   * who made the current decision, as the server derived it from the stored record. The ONLY source of
   * attribution: absent (e.g. a viewer the owner-only governance read does not serve) means unknown, and the line then says
   * neither "reviewer" nor "policy". Reviewer identity props only add a name to a decision already known to be human.
   */
  governanceDecidedBy?: LegacyDecidedBy | null;
  /** "not_current" when that decision was made on an earlier version of the report (server-derived). */
  governanceDecisionVersion?: "current" | "not_bound" | "not_current" | null;
  /**
   * whether the current approval/block covers the version shown, as the SERVER established it. The only
   * basis for an "Approved" title: absent (loading, a failed or unauthorised read, an older payload) is treated as
   * "unverified" — never as an approval.
   */
  governanceVersionState?: GovernanceVersionState | null;
  /**
   * Claims and videos are single-version records (content written once, at creation): a decision on one covers the only
   * version there is. Research runs never set this.
   */
  singleVersionRecord?: boolean;
  /**
   * the status is the browser's copy (a cached payload, or a governance read that has not succeeded). Such
   * a copy never presents a current approval; a cached block is still shown as a block.
   */
  statusCached?: boolean;
  /** Signed-in user's email; used to unmask their own address when shown as reviewer. */
  viewerEmail?: string | null;
  /**
   * Research runs, owner view only: submits a revised version after a reviewer requested changes. Offered only while
   * the current decision on this exact content is "changes requested"; the server re-checks and refuses otherwise.
   */
  onSubmitRevision?: () => void;
  /** State of a revision submission started from this line. */
  revisionState?: { busy: boolean; error: string | null };
}) {
  const { plan, governanceAssignedReviewerEmail } = useUserPlan();
  const dark = props.theme === "dark";
  const sub = dark ? "text-slate-400" : "text-slate-600";
  const link = dark ? "text-sky-400 hover:text-sky-300" : "text-sky-600 hover:text-sky-700";
  const strong = dark ? "text-slate-100" : "text-slate-800";
  const quote = dark ? "text-slate-300" : "text-slate-700";

  if (plan === "free" || !props.status) {
    return null;
  }

  // The content changed after the recorded decision (or the decision was superseded): no earlier decision is presented as
  // covering the current content.
  // Without the server's version state, other server fields may still PROVE an earlier version (never a current one).
  const versionState: GovernanceVersionState = props.singleVersionRecord
    ? "verified"
    : props.governanceVersionState != null
      ? normalizeGovernanceVersionState(props.governanceVersionState)
      : props.governanceDecisionVersion === "not_current" || props.governanceReviewBinding === "content_changed"
        ? "superseded"
        : "unverified";
  const contentChanged = props.governanceReviewBinding === "content_changed";
  // an approval title is shown only for an approval the server verified for this version.
  const approvalUnverified = props.status === "approved" && versionState === "unverified";
  const decidedBy: LegacyDecidedBy | null = props.governanceDecidedBy ?? null;
  // A human decision on this content, by the server's provenance — never inferred from reviewer props being present.
  const hasHumanReview = !contentChanged && decidedBy === "human";
  // an automated result evaluated on an earlier version of the report.
  const policyEarlier = !contentChanged && decidedBy === "policy" && props.governanceDecisionVersion === "not_current";
  // an automated result whose report version cannot be established (historical data).
  const policyUnverified = !contentChanged && decidedBy === "policy" && props.governanceDecisionVersion === "not_bound";
  const reviewerKnown = Boolean(props.governanceReviewedByUid?.trim() || props.governanceReviewerEmail?.trim());
  const unbound = hasHumanReview && props.governanceReviewBinding === "unbound";
  // A current "changes requested" decision on exactly this content.
  const changesRequested = props.status === "needs_review" && hasHumanReview;
  const who = reviewerDisplay(
    props.governanceReviewerEmail,
    props.governanceReviewedByUid,
    props.viewerEmail
  );
  const when = formatGovDate(props.governanceReviewedAt);
  const whenPhrase = when ? ` · ${when}` : "";
  const comment = (props.governanceReviewComment ?? "").trim();

  let shell: Shell;

  if (contentChanged && props.status === "blocked") {
    // A block stays in force until a new human review; the earlier attribution no longer describes this content.
    shell = {
      wrap: dark
        ? "border border-red-900/80 border-l-4 border-l-red-500 bg-red-950/35"
        : "border border-red-200 border-l-4 border-l-red-500 bg-red-50/95",
      dot: "bg-red-500",
      title: "Governance: Blocked — content changed since review; new review required",
      titleClass: dark ? "text-red-200" : "text-red-900",
    };
  } else if (contentChanged) {
    shell = {
      wrap: dark
        ? "border border-amber-900/70 border-l-4 border-l-amber-500 bg-amber-950/30"
        : "border border-amber-200 border-l-4 border-l-amber-500 bg-amber-50/95",
      dot: "bg-amber-500",
      title: "Governance: Content changed since review — new review required",
      titleClass: dark ? "text-amber-200" : "text-amber-950",
    };
  } else if (props.status === "approved" && props.statusCached) {
    shell = {
      wrap: dark
        ? "border border-slate-700 border-l-4 border-l-slate-400 bg-slate-900/40"
        : "border border-slate-200 border-l-4 border-l-slate-400 bg-slate-50/95",
      dot: "bg-slate-400",
      title: "Governance: Approved when last saved in this browser — current status not confirmed",
      titleClass: dark ? "text-slate-200" : "text-slate-800",
    };
  } else if (props.status === "approved" && versionState === "superseded" && !policyEarlier) {
    shell = {
      wrap: dark
        ? "border border-amber-900/70 border-l-4 border-l-amber-500 bg-amber-950/30"
        : "border border-amber-200 border-l-4 border-l-amber-500 bg-amber-50/95",
      dot: "bg-amber-500",
      title: "Governance: Not approved for this version",
      titleClass: dark ? "text-amber-200" : "text-amber-950",
    };
  } else if (approvalUnverified) {
    // unknown, unavailable or unestablished provenance — never "Approved".
    shell = {
      wrap: dark
        ? "border border-slate-700 border-l-4 border-l-slate-400 bg-slate-900/40"
        : "border border-slate-200 border-l-4 border-l-slate-400 bg-slate-50/95",
      dot: "bg-slate-400",
      title: decidedBy === "human" ? "Governance: Human approval not tied to a verified report version" : "Governance: Approval version not verified",
      titleClass: dark ? "text-slate-200" : "text-slate-800",
    };
  } else if (props.status === "approved" && policyUnverified) {
    shell = {
      wrap: dark
        ? "border border-amber-900/70 border-l-4 border-l-amber-500 bg-amber-950/30"
        : "border border-amber-200 border-l-4 border-l-amber-500 bg-amber-50/95",
      dot: "bg-amber-500",
      title: "Governance: Approval version not verified",
      titleClass: dark ? "text-amber-200" : "text-amber-950",
    };
  } else if (props.status === "approved" && policyEarlier) {
    // never "Approved" for content the approval was not evaluated on.
    shell = {
      wrap: dark
        ? "border border-amber-900/70 border-l-4 border-l-amber-500 bg-amber-950/30"
        : "border border-amber-200 border-l-4 border-l-amber-500 bg-amber-50/95",
      dot: "bg-amber-500",
      title: "Governance: Not approved for this version",
      titleClass: dark ? "text-amber-200" : "text-amber-950",
    };
  } else if (props.status === "approved") {
    if (hasHumanReview) {
      shell = {
        wrap: dark
          ? "border border-emerald-800/80 border-l-4 border-l-emerald-500 bg-emerald-950/40"
          : "border border-emerald-200 border-l-4 border-l-emerald-500 bg-emerald-50/95",
        dot: "bg-emerald-500",
        // a reviewer's approval recorded before version binding says it is not tied to this version.
        title: props.governanceReviewBinding === "unbound" ? "Governance: Approved — approval not tied to a specific report version" : "Governance: Approved",
        titleClass: dark ? "text-emerald-200" : "text-emerald-900",
      };
    } else {
      shell = {
        wrap: dark
          ? "border border-emerald-800/80 border-l-4 border-l-emerald-500 bg-emerald-950/40"
          : "border border-emerald-200 border-l-4 border-l-emerald-500 bg-emerald-50/95",
        dot: "bg-emerald-500",
        // policy or unknown provenance; the title makes no attribution (the meta line states what is known).
        title: "Governance: Approved",
        titleClass: dark ? "text-emerald-200" : "text-emerald-900",
      };
    }
  } else if (props.status === "blocked") {
    shell = {
      wrap: dark
        ? "border border-red-900/80 border-l-4 border-l-red-500 bg-red-950/35"
        : "border border-red-200 border-l-4 border-l-red-500 bg-red-50/95",
      dot: "bg-red-500",
      title: "Governance: Blocked",
      titleClass: dark ? "text-red-200" : "text-red-900",
    };
  } else if (props.status === "needs_review" && hasHumanReview) {
    shell = {
      wrap: dark
        ? "border border-orange-900/70 border-l-4 border-l-orange-500 bg-orange-950/30"
        : "border border-orange-200 border-l-4 border-l-orange-500 bg-orange-50/95",
      dot: "bg-orange-500",
      title: "Governance: Changes Requested",
      titleClass: dark ? "text-orange-200" : "text-orange-950",
    };
  } else {
    shell = {
      wrap: dark
        ? "border border-amber-900/70 border-l-4 border-l-amber-500 bg-amber-950/30"
        : "border border-amber-200 border-l-4 border-l-amber-500 bg-amber-50/95",
      dot: "bg-amber-500",
      // no promise that a reviewer will assess it — one may not be assigned (the line below says which).
      title: "Governance: Awaiting review",
      titleClass: dark ? "text-amber-200" : "text-amber-950",
    };
  }

  // attribution follows `decidedBy` only. Unknown provenance is said plainly, never filled in.
  const UNKNOWN_BASIS = "Who made this decision is not shown in this view";
  const metaLine = (): string | null => {
    if (props.status === "approved") {
      if (approvalUnverified && decidedBy === "policy") return "An automated approval whose report version was not recorded — not confirmed for this version";
      if (hasHumanReview) return reviewerKnown ? `Reviewed by ${who}${whenPhrase}` : "Approved by a reviewer";
      if (policyEarlier) return "An automated approval of an earlier version — this version has not been approved";
      if (policyUnverified) return "An automated approval whose report version was not recorded — not confirmed for this version";
      if (decidedBy === "policy") return "Automatically approved by your organization's policy";
      return UNKNOWN_BASIS;
    }
    if (props.status === "blocked") {
      if (hasHumanReview) return reviewerKnown ? `Blocked by ${who}${whenPhrase}` : "Blocked by a reviewer";
      if (policyEarlier) return "A policy block on an earlier version remains in force; it has not been reassessed for this version";
      if (policyUnverified) return "Blocked by your organization's policy — the report version it was evaluated against is not recorded";
      if (decidedBy === "policy") return "Blocked by your organization's policy";
      if (decidedBy === "human_earlier_version") return "A reviewer's block on an earlier version remains in force";
      return UNKNOWN_BASIS;
    }
    if (props.status === "needs_review" && hasHumanReview) {
      return reviewerKnown ? `Feedback from ${who}${whenPhrase}` : "Changes requested by a reviewer";
    }
    return null;
  };

  // a historical decision whose report changed afterwards keeps its reviewer and date, worded as history only.
  const historicalMeta =
    contentChanged && reviewerKnown && (props.status === "approved" || props.status === "blocked")
      ? `An earlier version was ${props.status === "approved" ? "approved" : "blocked"} by ${who}${whenPhrase} — that decision does not cover this version`
      : null;
  const baseMeta = contentChanged ? historicalMeta : metaLine();
  const meta = baseMeta && unbound ? `${baseMeta} · review not bound to a specific report version` : baseMeta;

  const inner = (
    <div className={`mt-2 rounded-lg p-4 ${shell.wrap}`}>
      <div className="flex gap-3">
        <span
          className={`mt-1 h-3 w-3 shrink-0 rounded-full ${shell.dot}`}
          aria-hidden
        />
        <div className="min-w-0 flex-1 space-y-1.5">
          <p className={`text-sm font-semibold ${shell.titleClass}`}>{shell.title}</p>
          {meta && <p className={`text-xs ${sub}`}>{meta}</p>}
          {props.status === "needs_review" && !hasHumanReview && !contentChanged && decidedBy !== null && (
            <p className={`text-xs ${sub}`}>
              {governanceAssignedReviewerEmail ? (
                <>
                  Your reviewer:{" "}
                  <span className={`font-medium ${strong}`}>
                    {maskEmail(governanceAssignedReviewerEmail, props.viewerEmail)}
                  </span>
                </>
              ) : (
                <>
                  Want someone to review your flagged runs?{" "}
                  <Link href="/profile" className={`font-medium underline ${link}`}>
                    Assign a reviewer in Account settings →
                  </Link>
                </>
              )}
            </p>
          )}
          {comment &&
            hasHumanReview && (
              <p className={`text-sm italic ${quote}`}>&quot;{comment}&quot;</p>
            )}
          {changesRequested && (
            <p className={`text-xs ${sub}`}>This version is not approved for reliance.</p>
          )}
          {changesRequested && props.onSubmitRevision && (
            <div className="space-y-1 pt-1">
              <button
                type="button"
                onClick={props.onSubmitRevision}
                disabled={props.revisionState?.busy === true}
                className="rounded-md bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-60"
              >
                {props.revisionState?.busy ? "Submitting revised version…" : "Submit revised version for review"}
              </button>
              <p className={`text-xs ${sub}`}>Generates a new version of this report. It replaces this version and needs a new review; this feedback stays in the review history.</p>
              {props.revisionState?.error && <p className={`text-xs ${dark ? "text-red-300" : "text-red-700"}`}>{props.revisionState.error}</p>}
            </div>
          )}
        </div>
      </div>
    </div>
  );

  if (plan === "lite") {
    return (
      <div className="mt-1">
        {inner}
        <p className={`mt-2 text-xs ${sub}`}>
          <Link href="/pricing" className={`font-medium underline ${link}`}>
            Governance review is available on the 5-Model plan. Upgrade →
          </Link>
        </p>
      </div>
    );
  }

  return <div className="mt-1">{inner}</div>;
}
