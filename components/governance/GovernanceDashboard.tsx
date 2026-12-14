"use client";

/**
 * Org governance dashboard: review queue, policy editor, audit log.
 */

import { governanceStatusPresentation, type GovernanceVersionState } from "@/lib/governance/approvalPresentation";
import { legacyPolicyReasonsNote } from "@/lib/governance/legacyDecisionLabels";
import { claimScoreText } from "@/lib/verification/claimConsensusPresentation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { useAuth } from "@/components/AuthProvider";
import { useUserPlan } from "@/hooks/useUserPlan";
import type { GovernancePolicy } from "@/lib/governance/evaluateGovernance";
import { isValidReviewThresholdValue } from "@/lib/governance/familyReviewThresholds";
import ScoreTypeThresholdsSection from "@/components/governance/ScoreTypeThresholdsSection";
import { buildPolicyPatch } from "@/components/governance/policyPatch";
import { runModelFamilyName } from "@/lib/panel/runModelIdentity";
import type { ConsensusScoreWithheldReason, StoredConsensusIndependence } from "@/lib/panel/independentVoices";
import { QUALIFIED_DISAGREEMENT_TEXT, type QualifiedDisagreementBasis } from "@/lib/panel/storedDisagreementIndependence";
import {
  formatFullDatetime,
  formatRelativeTime,
  readApiErrorMessage,
  truncateText,
} from "./governanceUtils";
import { auditActorDisplay, auditRunOwnerDisplay, type AuditIdentityViewer } from "./auditIdentityDisplay";
import { maskEmail } from "@/lib/utils/maskEmail";
import {
  applyLocalReview,
  buildQueueView,
  loadQueueSources,
  type HistorySource,
  type PendingSource,
} from "./queueView";
import { governanceReviewRequestBody } from "@/lib/governance/reviewRequestBodies";

type TabId = "queue" | "policies" | "audit";

type GovernanceQueueScope = "admin_global" | "assigners" | "no_assigners";

type QueueRow = {
  runId: string;
  /** Research: server-computed reference of the report version this row shows (submitted with a decision). */
  reviewContent?: { profile: string; algorithm: string; digest: string } | null;
  /** Research: how the recorded decision relates to the current content. */
  reviewBinding?: "none" | "unbound" | "current" | "content_changed";
  governanceReasonsBinding?: "current" | "earlier_version" | "unknown";
  /** Research rows: server version state; absent = unverified (never shown as an approval). */
  governanceVersionState?: GovernanceVersionState;
  collection: "runs" | "verifications" | "videoVerifications";
  runType: "research" | "verification" | "video";
  question: string;
  consensusScore: number | null;
  evidenceQuality: string | null;
  /** Research: stored score withheld — fewer than two independent executing models, or independence not recorded. */
  consensusWithheld?: ConsensusScoreWithheldReason;
  /** Claim rows (R4): the presented score is over panel slot responses, not independent corroboration. */
  consensusBasis?: "slot_responses";
  governanceStatus: "approved" | "needs_review" | "blocked";
  governanceReasons: string[];
  modelHealth: { ok: number; substituted: number; failed: number };
  verificationVerdict?: string;
  /** `label` (claim rows, R4): the slot's validated executing identity when it is not the bare slot family. */
  modelVerdicts?: { modelId: string; label?: string; verdict: string; confidence: string; summary?: string }[];
  agreementSummary?: string;
  dissentSummary?: string;
  disagreements?: string[];
  agreementPoints?: string[];
  disagreementPoints?: string[];
  correctParts?: string[];
  incorrectParts?: string[];
  keyFindings?: string[];
  /** Research / claim / video: stored signals that are not agreement or disagreement between independent models, with the reason. */
  qualifiedDisagreements?: { text: string; basis: QualifiedDisagreementBasis }[];
  /** Research / claim / video: the stored rows do not prove ≥ 2 independent executing models. */
  modelIndependence?: Exclude<StoredConsensusIndependence, "independent">;
  /** Claim / video: fewer than two independent models answered — the verdict as one model's assessment. */
  singleModelAssessment?: string;
  claimVerdictSummary?: string;
  createdAt: string;
  userId: string;
  userEmail: string;
  /** ISO timestamp: run owner assigned the current viewer as reviewer */
  ownerAssignedReviewerAt?: string;
  governanceReviewedBy?: string;
  governanceReviewedAt?: string;
  governanceReviewComment?: string;
};

/** Compact email for table/badge; full address via title tooltip. */
function shortenEmailForQueue(emailOrUid: string): string {
  const trimmed = emailOrUid.trim();
  if (!trimmed) return "—";
  const at = trimmed.indexOf("@");
  if (at < 0) return truncateText(trimmed, 18);
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (trimmed.length <= 22) return trimmed;
  const domShort = domain.length > 2 ? `${domain.slice(0, 2)}…` : domain;
  return `${local}@${domShort}`;
}

function formatReviewerAssignedDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function formatQueueClaimVerdictLabel(raw: string | undefined): string {
  if (!raw) return "";
  const k = raw.toLowerCase().replace(/\s+/g, "_");
  const map: Record<string, string> = {
    confirmed: "Confirmed",
    disputed: "Disputed",
    partially_true: "Partially True",
    unverifiable: "Unverifiable",
  };
  return map[k] ?? raw.replace(/_/g, " ");
}

function queueClaimVerdictToneClass(raw: string | undefined): string {
  const k = (raw ?? "").toLowerCase().replace(/\s+/g, "_");
  if (k === "confirmed") return "text-emerald-400";
  if (k === "disputed") return "text-red-400";
  if (k === "partially_true") return "text-amber-400";
  if (k === "unverifiable") return "text-cp-muted";
  return "text-cp-text";
}

const videoVerdictBadge: Record<string, { label: string; colorClass: string }> = {
  authentic_captured: { label: "Camera Footage", colorClass: "bg-emerald-900/30 text-emerald-400" },
  authentic_produced: { label: "Produced Content", colorClass: "bg-blue-900/30 text-blue-400" },
  likely_manipulated: { label: "Manipulated", colorClass: "bg-red-900/30 text-red-400" },
  inconclusive: { label: "Inconclusive", colorClass: "bg-amber-900/30 text-amber-400" },
  insufficient: { label: "Insufficient", colorClass: "bg-cp-raised text-cp-muted" },
  authentic: { label: "Authentic", colorClass: "bg-emerald-900/30 text-emerald-400" },
};

function formatQueueVideoVerdictLabel(raw: string | undefined): string {
  if (!raw) return "";
  const k = raw.toLowerCase().replace(/\s+/g, "_");
  return videoVerdictBadge[k]?.label ?? raw.replace(/_/g, " ");
}

function queueVideoVerdictBadgeClass(raw: string | undefined): string {
  const k = (raw ?? "").toLowerCase().replace(/\s+/g, "_");
  return videoVerdictBadge[k]?.colorClass ?? "bg-cp-raised text-cp-text";
}

function queueModelVerdictToneClass(verdict: string): string {
  const s = verdict.toLowerCase();
  if (s === "failed" || s.includes("parse")) return "text-cp-muted";
  if (s.includes("partially")) return "text-amber-400";
  if (s.includes("inaccurate")) return "text-red-400";
  if (s.includes("accurate") && !s.includes("inaccurate")) return "text-emerald-400";
  if (s.includes("unverifiable")) return "text-cp-muted";
  return "text-cp-text";
}

function queueModelVerdictBadgeClass(verdict: string): string {
  const s = verdict.toLowerCase();
  if (s === "failed" || s.includes("parse")) return "bg-cp-raised text-cp-muted";
  if (s === "declined") return "bg-amber-900/30 text-amber-400 ring-1 ring-amber-700/40";
  if (s === "authentic_captured" || s === "authentic") return "bg-emerald-900/30 text-emerald-400 ring-1 ring-emerald-700/40";
  if (s === "authentic_produced") return "bg-blue-900/30 text-blue-400 ring-1 ring-blue-700/40";
  if (s === "likely_manipulated") return "bg-red-900/30 text-red-400 ring-1 ring-red-700/40";
  if (s === "inconclusive") return "bg-amber-900/30 text-amber-400 ring-1 ring-amber-700/40";
  if (s === "insufficient") return "bg-cp-raised text-cp-muted ring-1 ring-cp-border";
  if (s.includes("partially")) return "bg-amber-900/30 text-amber-400 ring-1 ring-amber-700/40";
  if (s.includes("inaccurate")) return "bg-red-900/30 text-red-400 ring-1 ring-red-700/40";
  if (s.includes("accurate") && !s.includes("inaccurate"))
    return "bg-emerald-900/30 text-emerald-400 ring-1 ring-emerald-700/40";
  if (s.includes("unverifiable")) return "bg-cp-raised text-cp-muted ring-1 ring-cp-border";
  return "bg-cp-raised text-cp-text ring-1 ring-cp-border";
}

function queueRowUserPresentation(
  row: QueueRow,
  viewerUid: string | null | undefined,
  viewerEmail?: string | null
) {
  const isSelf = Boolean(viewerUid && row.userId && row.userId === viewerUid);
  const rawEmail = (row.userEmail || "").trim();
  const id = (row.userId || "").trim();

  if (isSelf) {
    const full = rawEmail || id || "—";
    return { isSelf, full, displayShort: "You" as const };
  }

  if (rawEmail.includes("@")) {
    const masked = maskEmail(rawEmail, viewerEmail);
    return { isSelf, full: masked, displayShort: masked };
  }

  const fallback = rawEmail || id;
  const full = fallback || "—";
  const displayShort = shortenEmailForQueue(fallback || id);
  return { isSelf, full, displayShort };
}

function queueTableEmptyCopy(params: {
  snapshotLen: number;
  displayedLen: number;
  queueScope: GovernanceQueueScope | null;
  isAdminUser: boolean;
  queueStatus: "needs_review" | "blocked" | "approved" | "all";
  queueRunType: "all" | "research" | "verification" | "video";
}): string {
  if (params.snapshotLen > 0 && params.displayedLen === 0) {
    return "No runs match the current filter. Try another status or type.";
  }
  if (params.snapshotLen === 0) {
    if (params.queueScope === "admin_global" || params.isAdminUser) {
      return "No runs in the system yet.";
    }
    if (params.queueScope === "no_assigners") {
      return "No runs to review. When another user assigns you as their reviewer, their flagged runs will appear here. You can enable reviewer availability in Account → Governance Settings.";
    }
    if (
      params.queueScope === "assigners" &&
      params.queueStatus === "needs_review" &&
      params.queueRunType === "all"
    ) {
      return "No runs need review right now. Runs that fall below policy thresholds will appear here.";
    }
    return "No runs match the current filter. Runs that fall below policy thresholds will appear here when they need review.";
  }
  return "No runs match the current filter. Runs that fall below policy thresholds will appear here when they need review.";
}

function BackToPanelNav({ className = "" }: { className?: string }) {
  return (
    <Link
      href="/"
      className={`inline-flex items-center gap-2 text-sm font-medium text-cp-text transition-colors hover:text-cp-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-cp-accent focus-visible:ring-offset-2 rounded ${className}`}
    >
      <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden />
      Back to research and claim verification
    </Link>
  );
}

type AuditEvent = {
  id: string;
  action: string;
  byUid: string;
  byEmail: string;
  at: string;
  comment?: string;
  prevStatus?: string;
  nextStatus?: string;
  reasons?: string[];
  policyVersion?: number;
  changes?: string[];
  runId?: string;
  collection?: string;
  runType?: string;
  runOwnerEmail?: string;
  runOwnerIsViewer?: boolean;
  /** Server-decided: this viewer may open the row's trail. Only `true` offers the control (fail closed). */
  trailAvailable?: boolean;
  question?: string;
  consensusScore?: number | null;
  /** Claim events (R5, app/api/governance/audit): presentation-only — the recorded score is withheld with this reason. */
  consensusWithheld?: ConsensusScoreWithheldReason;
  /** Claim events (R5): the recorded score was computed over panel slot responses, not independent corroboration. */
  consensusBasis?: "slot_responses";
};

/** Shown instead of the trail control when the trail can't be opened. Names no owner and no reason beyond scope. */
export const AUDIT_TRAIL_UNAVAILABLE_COPY = "Trail unavailable: this run is outside your current review access.";

/**
 * The drilldown target for a row: the SAME trimmed `runId` / `collection` the server classified the row by
 * (`auditParentOf` in app/api/governance/audit/route.ts), so the request reads the parent the list judged.
 * `null` for rows that have no trail (no run id, policy rows, unknown collections).
 */
export function auditTrailTarget(ev: { runId?: string; collection?: string }): { runId: string; collection: "runs" | "verifications" | "videoVerifications" } | null {
  const runId = (ev.runId ?? "").trim();
  if (!runId || runId === "policy") return null;
  const collection = (ev.collection ?? "").trim();
  if (collection === "" || collection === "runs") return { runId, collection: "runs" };
  if (collection === "verifications" || collection === "videoVerifications") return { runId, collection };
  return null;
}

type AuditInlineTrailState = {
  eventId: string;
  runId: string;
  collection: "runs" | "verifications" | "videoVerifications";
  events: AuditEvent[];
  loading: boolean;
  error: string | null;
} | null;

/**
 * Immutable Adaptive Review History and Admin Audit Integration — additive
 * label override for the new `adaptive_human_review_decided` action. Every
 * other action falls through unchanged to the existing generic
 * `action.replace(/_/g, " ").toUpperCase()` transform at its one call site
 * below — this function does not change how any legacy action renders.
 */
function governanceAuditActionDisplayLabel(action: string): string | null {
  // new report content superseded an automated status (it no longer applies to the current version).
  if (action === "automated_status_superseded") return "Automated status superseded by new content";
  if (action === "adaptive_human_review_decided") return "Adaptive review decided";
  // Part E3 — Single-Reviewer Assignment for Adaptive Human Review.
  if (action === "adaptive_human_review_reviewer_assigned") return "Reviewer assigned";
  if (action === "adaptive_human_review_reviewer_reassigned") return "Reviewer reassigned";
  if (action === "adaptive_human_review_reviewer_unassigned") return "Reviewer unassigned";
  // Transactional Multi-Reviewer Finalization, Part E.
  if (action === "adaptive_review_panel_finalized") return "Panel finalized";
  // Multi-Reviewer Owner Override, Part F.
  if (action === "adaptive_review_panel_owner_overridden") return "Panel overridden by owner";
  return null;
}

function auditActionBadgeLg(action: string): string {
  const base =
    "inline-flex items-center rounded-md px-3 py-1 text-xs font-bold uppercase tracking-wide";
  switch (action) {
    case "approved":
      return `${base} bg-emerald-600 text-white`;
    case "blocked":
      return `${base} bg-red-600 text-white`;
    case "changes_requested":
      return `${base} bg-amber-400 text-amber-950`;
    case "policy_updated":
      return `${base} bg-sky-600 text-white`;
    default:
      return `${base} bg-cp-raised text-cp-muted`;
  }
}

function auditActionBadgeSm(action: string): string {
  const base =
    "inline-flex items-center rounded px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide";
  switch (action) {
    case "approved":
      return `${base} bg-emerald-600 text-white`;
    case "blocked":
      return `${base} bg-red-600 text-white`;
    case "changes_requested":
      return `${base} bg-amber-400 text-amber-950`;
    case "policy_updated":
      return `${base} bg-sky-600 text-white`;
    default:
      return `${base} bg-cp-raised text-cp-muted`;
  }
}

function auditCardLeftBorder(action: string): string {
  switch (action) {
    case "approved":
      return "border-l-emerald-500";
    case "blocked":
      return "border-l-red-500";
    case "changes_requested":
      return "border-l-amber-500";
    case "policy_updated":
      return "border-l-sky-600";
    default:
      return "border-l-cp-faint";
  }
}

function auditConsensusDisplayClass(score: number): string {
  if (score > 75) return "text-emerald-400";
  if (score >= 50) return "text-amber-400";
  return "text-red-400";
}

function actorByLabelForAction(action: string): string {
  switch (action) {
    case "approved":
      return "Reviewed by";
    case "blocked":
      return "Blocked by";
    case "changes_requested":
      return "Feedback by";
    case "policy_updated":
      return "Updated by";
    default:
      return "By";
  }
}

function renderGovernanceStatusToken(status: string) {
  const s = status.trim();
  const cls =
    s === "approved"
      ? "font-semibold text-emerald-400"
      : s === "blocked"
        ? "font-semibold text-red-400"
        : s === "needs_review"
          ? "font-semibold text-amber-400"
          : "font-semibold text-cp-muted";
  return <span className={cls}>{s}</span>;
}

function governanceTransitionArrowClass(status: string): string {
  const s = status.trim();
  if (s === "approved") return "text-emerald-400";
  if (s === "blocked") return "text-red-400";
  if (s === "needs_review") return "text-amber-400";
  return "text-cp-faint";
}

function AuditResultBlock({ ev }: { ev: AuditEvent }) {
  if (ev.action === "policy_updated") return null;
  const prev = ev.prevStatus?.trim();
  const next = ev.nextStatus?.trim();
  if (prev && next && prev === next) {
    return (
      <p className="text-sm text-cp-text">
        <span className="font-medium text-cp-muted">Decision:</span>{" "}
        {renderGovernanceStatusToken(next)}
        <span className="ml-1 text-xs font-normal text-cp-muted">
          (no status change — likely duplicate or legacy row)
        </span>
      </p>
    );
  }
  if (prev && next) {
    return (
      <p className="text-sm text-cp-text">
        <span className="font-medium text-cp-muted">Decision:</span>{" "}
        {renderGovernanceStatusToken(prev)}
        <span className={`mx-1 font-semibold ${governanceTransitionArrowClass(next)}`}>→</span>
        {renderGovernanceStatusToken(next)}
        {ev.action === "changes_requested" && prev === "needs_review" && next === "needs_review" ? (
          <span className="text-cp-muted"> (changes requested)</span>
        ) : null}
      </p>
    );
  }
  if (next) {
    return (
      <p className="text-sm text-cp-text">
        <span className="font-medium text-cp-muted">Decision:</span>{" "}
        <span className={`font-semibold ${governanceTransitionArrowClass(next)}`}>→</span>{" "}
        {renderGovernanceStatusToken(next)}
      </p>
    );
  }
  return null;
}

/** Exported for the list/trail identity-parity render test only. */
export function AuditLogEventCard(props: {
  ev: AuditEvent;
  inlineTrail: AuditInlineTrailState;
  onToggleTrail: () => void;
  viewer: AuditIdentityViewer;
}) {
  const { ev, inlineTrail, onToggleTrail, viewer } = props;
  const expanded = inlineTrail?.eventId === ev.id;
  const trail = expanded ? inlineTrail : null;
  const rt = runTypeAuditBadge(ev.runType);
  const runBy = auditRunOwnerDisplay(ev, viewer);
  const actorLabel = actorByLabelForAction(ev.action);
  const actorDisplay = auditActorDisplay(ev, viewer);
  const border = auditCardLeftBorder(ev.action);
  const score =
    typeof ev.consensusScore === "number" && Number.isFinite(ev.consensusScore)
      ? Math.round(ev.consensusScore)
      : null;
  const hasTrail = auditTrailTarget(ev) !== null;
  const showTrailBtn = hasTrail && ev.trailAvailable === true;
  const actionLabel = (governanceAuditActionDisplayLabel(ev.action) ?? ev.action.replace(/_/g, " ")).toUpperCase();

  return (
    <li className={`rounded-xl border border-cp-border bg-cp-surface shadow-sm border-l-4 ${border}`}>
      <div className="space-y-3 p-4 sm:p-5">
        <div className="flex flex-wrap items-center gap-2 gap-y-2">
          <span className={auditActionBadgeLg(ev.action)}>{actionLabel}</span>
          {rt ? (
            <span className={`rounded px-2 py-0.5 text-[10px] font-bold ${rt.cls}`}>{rt.label}</span>
          ) : null}
          {score != null ? (
            // R6 owner decision B2: a claim score that is not a multi-model consensus keeps its recorded number with a
            // qualifier (not independent corroboration / unverified), in a neutral colour; its visible text is its
            // accessible name (no separate aria-label / title).
            <span
              className={
                ev.consensusWithheld
                  ? "text-xs font-medium text-cp-muted"
                  : `text-sm font-bold tabular-nums ${auditConsensusDisplayClass(score)}`
              }
            >
              {claimScoreText(ev, (n) => `${Math.round(n)}/100`, "", { notIndependent: "qualify" })}
            </span>
          ) : null}
          <time
            className="ml-auto shrink-0 text-sm text-cp-muted"
            title={formatFullDatetime(ev.at)}
            dateTime={ev.at}
          >
            {formatRelativeTime(ev.at)}
          </time>
        </div>

        {ev.action === "policy_updated" ? (
          <div className="space-y-2 text-sm">
            <p>
              <span className="font-medium text-cp-muted">Updated by:</span>{" "}
              <span className="text-cp-text">{actorDisplay}</span>
            </p>
            {typeof ev.policyVersion === "number" ? (
              <p>
                <span className="font-medium text-cp-muted">Policy version:</span>{" "}
                <span className="text-cp-text">
                  {ev.policyVersion > 1
                    ? `v${ev.policyVersion - 1} → v${ev.policyVersion}`
                    : `v${ev.policyVersion}`}
                </span>
              </p>
            ) : null}
            {ev.comment?.trim() ? (
              <p>
                <span className="font-medium text-cp-muted">Comment:</span>{" "}
                <span className="italic text-cp-muted">&quot;{ev.comment}&quot;</span>
              </p>
            ) : null}
          </div>
        ) : (
          <>
            {ev.question ? (
              <p className="text-sm leading-snug text-cp-text">&quot;{ev.question}&quot;</p>
            ) : null}
            <div className="space-y-1.5 text-sm">
              <p>
                <span className="font-medium text-cp-muted">Run by:</span>{" "}
                <span className="text-cp-text">{runBy}</span>
              </p>
              <p>
                <span className="font-medium text-cp-muted">{actorLabel}:</span>{" "}
                <span className="text-cp-text">{actorDisplay}</span>
              </p>
              <AuditResultBlock ev={ev} />
              {ev.comment?.trim() ? (
                <p>
                  <span className="font-medium text-cp-muted">Comment:</span>{" "}
                  <span className="italic text-cp-muted">&quot;{ev.comment}&quot;</span>
                </p>
              ) : null}
            </div>
          </>
        )}

        {ev.action !== "policy_updated" ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-cp-border pt-2">
            {typeof ev.policyVersion === "number" ? (
              <span className="text-xs text-cp-muted">Policy: v{ev.policyVersion}</span>
            ) : (
              <span />
            )}
            {showTrailBtn ? (
              <button
                type="button"
                className="text-sm font-semibold text-cp-accent hover:underline"
                onClick={onToggleTrail}
              >
                {expanded ? "Hide trail" : "Open trail →"}
              </button>
            ) : hasTrail ? (
              <span className="text-xs text-cp-muted">{AUDIT_TRAIL_UNAVAILABLE_COPY}</span>
            ) : (
              <span />
            )}
          </div>
        ) : null}
      </div>

      {expanded && trail ? (
        <div className="border-t border-cp-border bg-cp-raised px-4 py-3 sm:px-5">
          {trail.loading ? (
            <p className="text-sm text-cp-muted">Loading event history…</p>
          ) : null}
          {trail.error ? <p className="text-sm text-red-400">{trail.error}</p> : null}
          {!trail.loading && !trail.error && trail.events.length === 0 ? (
            <p className="text-sm text-cp-muted">No additional events found for this run.</p>
          ) : null}
          {!trail.loading && !trail.error && trail.events.length > 0 ? (
            <ul className="space-y-2">
              {trail.events.map((e) => (
                <li
                  key={e.id}
                  className="rounded-lg border border-cp-border bg-cp-surface px-3 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span className={auditActionBadgeSm(e.action)}>
                      {e.action.replace(/_/g, " ").toUpperCase()}
                    </span>
                    <time
                      className="text-cp-faint"
                      title={formatFullDatetime(e.at)}
                      dateTime={e.at}
                    >
                      {formatRelativeTime(e.at)}
                    </time>
                  </div>
                  {auditStatusLine(e) ? (
                    <p className="mt-1 text-cp-muted">{auditStatusLine(e)}</p>
                  ) : null}
                  <p className="mt-0.5 text-cp-muted">by {auditActorDisplay(e, viewer)}</p>
                  {e.comment?.trim() ? (
                    <p className="mt-1 italic text-cp-muted">&quot;{e.comment}&quot;</p>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function auditStatusLine(ev: AuditEvent): string | null {
  if (ev.action === "policy_updated") {
    if (typeof ev.policyVersion === "number") return `Policy v${ev.policyVersion}`;
    return null;
  }
  const prev = ev.prevStatus?.trim();
  const next = ev.nextStatus?.trim();
  if (prev && next && prev === next) return `${next} (no change)`;
  if (prev && next) return `${prev} → ${next}`;
  if (next) return `→ ${next}`;
  if (prev) return `${prev} →`;
  return null;
}

function runTypeAuditBadge(runType: string | undefined): { label: string; cls: string } | null {
  if (runType === "claim") return { label: "CLAIM", cls: "bg-violet-900/30 text-violet-400" };
  if (runType === "video") return { label: "VIDEO", cls: "bg-indigo-900/30 text-indigo-400" };
  if (runType === "research") return { label: "RESEARCH", cls: "bg-cp-raised text-cp-muted" };
  return null;
}

const VERDICTS: { key: string; label: string }[] = [
  { key: "Disputed", label: "Disputed" },
  { key: "Unverifiable", label: "Unverifiable" },
  { key: "Partially True", label: "Partially True" },
  { key: "Confirmed", label: "Confirmed" },
];

function statusChipClasses(status: string): { wrap: string; label: string } {
  if (status === "blocked") {
    return {
      wrap: "bg-red-900/40 text-red-400",
      label: "Blocked",
    };
  }
  if (status === "approved") {
    return {
      wrap: "bg-emerald-900/40 text-emerald-400",
      label: "Approved",
    };
  }
  return {
    wrap: "bg-amber-900/40 text-amber-400",
    label: "Review",
  };
}

/**
 * the queue's status chip. An AUTOMATED status (no human decision on the row) whose policy evaluation read an earlier
 * version of the report is never shown as a plain "Approved" / "Blocked" for this version (historical data written before
 * new content superseded it; new data is moved to review in the content write itself).
 */
export function queueStatusChip(row: Pick<QueueRow, "governanceStatus" | "collection" | "reviewBinding" | "governanceReasonsBinding" | "governanceVersionState">): { wrap: string; label: string } {
  // one rule for every research row, human or automated — "Approved" only for an approval the server
  // verified for this version. A row without a version state (the full read failed, an older payload) is unverified.
  if (row.collection === "runs") {
    const p = governanceStatusPresentation(row.governanceStatus, row.governanceVersionState);
    const v = row.governanceVersionState;
    if (row.governanceStatus === "approved" && p && !p.isCurrentApproval) {
      return { wrap: "bg-amber-900/40 text-amber-400", label: v === "superseded" ? "Not approved for this version" : "Approval version not verified" };
    }
    if (row.governanceStatus === "blocked" && v !== "verified") {
      return { wrap: "bg-red-900/40 text-red-400", label: v === "superseded" ? "Blocked (earlier version)" : "Blocked (version not verified)" };
    }
  }
  const automatedOnEarlierVersion =
    row.collection === "runs" && (row.reviewBinding === "none" || row.reviewBinding === undefined) && row.governanceReasonsBinding === "earlier_version";
  if (automatedOnEarlierVersion && row.governanceStatus === "approved") return { wrap: "bg-amber-900/40 text-amber-400", label: "Not approved for this version" };
  if (automatedOnEarlierVersion && row.governanceStatus === "blocked") return { wrap: "bg-red-900/40 text-red-400", label: "Blocked (earlier version)" };
  // an automated status whose version cannot be established (historical rows) is never a plain "Approved".
  const automatedUnverified =
    row.collection === "runs" && (row.reviewBinding === "none" || row.reviewBinding === undefined) && row.governanceReasonsBinding === "unknown";
  if (automatedUnverified && row.governanceStatus === "approved") return { wrap: "bg-amber-900/40 text-amber-400", label: "Approval version not verified" };
  if (automatedUnverified && row.governanceStatus === "blocked") return { wrap: "bg-red-900/40 text-red-400", label: "Blocked (version not verified)" };
  return statusChipClasses(row.governanceStatus);
}

/**
 * The queue's consensus text for a row: a research row whose stored score is withheld (fewer than two independent
 * executing models, or independence not recorded — see `consensusWithheld`) shows the reason, never a number.
 */
export function queueConsensusText(row: Pick<QueueRow, "consensusScore" | "consensusWithheld"> & { consensusBasis?: unknown }, withDenominator: boolean): string {
  // R4 owner ruling: a claim score over slots that are not each a distinct identified model is not corroboration — the
  // shared renderer (R5) adds the qualifier, exactly as on every other claim score surface.
  return claimScoreText(row, (n) => (withDenominator ? `${Math.round(n)}/100` : String(Math.round(n))), "—");
}

/**
 * Render-time withholding (governance queue): the queue DTO carries the STORED consensus score and evidence quality
 * (governance-queue metadata, unchanged) plus the additive `consensusWithheld` reason. When the reason is set, neither
 * the number, its colour nor the evidence-quality chip is presented — the score cell shows the reason instead.
 */
export function queuePresentedScore(row: Pick<QueueRow, "consensusScore" | "consensusWithheld">): number | null {
  return row.consensusWithheld ? null : row.consensusScore ?? null;
}

/** The evidence quality the queue presents for a row: none while its stored score is withheld (`consensusWithheld`). */
export function queuePresentedEvidenceQuality(row: Pick<QueueRow, "evidenceQuality" | "consensusWithheld">): string | null {
  return row.consensusWithheld ? null : row.evidenceQuality ?? null;
}

/**
 * A research row's stored disagreement lines presented as disagreements between independent executing models. Fails
 * closed — a line is shown only when the DTO positively establishes it as genuine:
 *  - the row's execution is verified independent (no `modelIndependence`: the persisted rows prove >= 2 independent
 *    executing models, judged by the shared gate). Below that ("insufficient" / "unverified") NO stored line is a
 *    disagreement between models;
 *  - the line is not a qualified entry. Since C-c (CC-16, D-2) the route lists EVERY non-genuine stored line, bullet and
 *    point forms, by exact text (no cap), so a line absent from the list is genuine; the former saturation rule (a
 *    capped list hid every line once full) is gone.
 * Qualified lines stay under their own heading. Presentation only: the DTO base keys and every decision are unchanged.
 */
export function queueResearchDisagreementLines(
  lines: readonly string[] | undefined,
  row: Pick<QueueRow, "qualifiedDisagreements" | "modelIndependence">
): string[] {
  if (row.modelIndependence === "insufficient" || row.modelIndependence === "unverified") return [];
  const qualified = new Set((row.qualifiedDisagreements ?? []).map((d) => d.text));
  return (lines ?? []).filter((line) => !qualified.has(line));
}

/**
 * Heading of a research row's stored key findings: below two independent executing models (or with independence not
 * recorded) they are one model's findings, never presented as the panel's.
 */
export function queueKeyFindingsHeading(row: Pick<QueueRow, "modelIndependence">): string {
  if (row.modelIndependence === "insufficient") return "Key findings (synthesis — one independent model; not a consensus)";
  if (row.modelIndependence === "unverified") return "Key findings (synthesis — model independence unverified)";
  return "Key findings (synthesis)";
}

/** Heading of the stored disagreement lines that are not disagreements between independent models. */
export const QUALIFIED_DISAGREEMENTS_HEADING = "Recorded differences not counted as model disagreements";

/** Claim / video row note when the stored rows do not prove >= 2 independent executing models. */
export const QUEUE_VERIFICATION_INDEPENDENCE_NOTE: Readonly<Record<"insufficient" | "unverified", string>> = Object.freeze({
  insufficient:
    "Fewer than two independent models answered (slots answered by the same substitute model count as one) — no agreement or disagreement between models.",
  unverified: "Independent-model coverage unverified — nothing here is presented as agreement or disagreement between models.",
});

/** The suffix the route's 35933c8 per-verdict line carries (`buildVerificationQueueReviewExtras` / `buildVideoQueueReviewExtras`). */
const OTHERS_DISAGREE_SUFFIX = " (others disagree)";

/**
 * The route's `agreementSummary` ("k/n models say <verdict>", 35933c8) parsed to its tally, or null when it is absent,
 * malformed, or names no verdict (a row without a stored `verdict` field — then the tally and the per-verdict lines may
 * be grouped differently, so nothing is derived from it).
 */
export function queueAgreementTally(summary: string | undefined): { k: number; n: number; verdict: string } | null {
  if (typeof summary !== "string") return null;
  const m = /^(\d+)\/(\d+) models say (.*)$/.exec(summary);
  if (!m) return null;
  const k = Number(m[1]);
  const n = Number(m[2]);
  const verdict = m[3];
  if (!Number.isInteger(k) || !Number.isInteger(n) || n < 1 || k < 1 || k > n || verdict.trim().length === 0) return null;
  return { k, n, verdict };
}

/**
 * C-b CB-21 (O14 render correction, PQ-3 ruling: a render-time rule from `agreementSummary`, no fifth DTO key). The
 * route's stored-shape line "<names> rated as <verdict> (others disagree)" is emitted for every verdict group of one or
 * two answering slots — also when every answering slot gave the SAME verdict, where no other model answered
 * differently. The tally and those lines are computed over the same rows (status "ok"), and when the tally names a
 * verdict every one of its rows recorded a `verdict` field, so both group the rows identically: a unanimous tally
 * (k = n) proves no answering slot gave a different verdict, and every "(others disagree)" line is dropped. Any other
 * tally (k < n, or none parseable) keeps the lines exactly as before. Lines without the suffix are never touched.
 */
export function queueRenderedDisagreementPoints(row: Pick<QueueRow, "disagreementPoints" | "agreementSummary">): string[] {
  const lines = row.disagreementPoints ?? [];
  const tally = queueAgreementTally(row.agreementSummary);
  if (!tally || tally.k !== tally.n) return [...lines];
  return lines.filter((line) => !line.endsWith(OTHERS_DISAGREE_SUFFIX));
}

/**
 * What a claim / video row's expanded view presents as agreement and disagreement between models. A row the route marks
 * with `modelIndependence` (fewer than two independent executing models, or independence not recorded) presents NONE
 * — whatever lines it carries — and shows the note, the single-model assessment and the qualified signals instead.
 */
export function queueVerificationAgreementView(
  row: Pick<
    QueueRow,
    "agreementPoints" | "agreementSummary" | "disagreementPoints" | "dissentSummary" | "disagreements" | "modelIndependence" | "qualifiedDisagreements" | "singleModelAssessment"
  >
): {
  agreeLines: string[];
  disagreeLines: string[];
  note: string | null;
  singleModelAssessment: string | null;
  qualified: { text: string; basis: QualifiedDisagreementBasis }[];
} {
  const qualified = row.qualifiedDisagreements ?? [];
  if (row.modelIndependence === "insufficient" || row.modelIndependence === "unverified") {
    return {
      agreeLines: [],
      disagreeLines: [],
      note: QUEUE_VERIFICATION_INDEPENDENCE_NOTE[row.modelIndependence],
      singleModelAssessment: row.singleModelAssessment ?? null,
      qualified,
    };
  }
  const agreeLines =
    row.agreementPoints && row.agreementPoints.length > 0 ? row.agreementPoints : row.agreementSummary ? [row.agreementSummary] : [];
  // C-b CB-21 (O14, PQ-3): render-time only — the DTO is unchanged.
  const disagreementPoints = queueRenderedDisagreementPoints(row);
  const disagreeLines = [
    ...disagreementPoints,
    ...(disagreementPoints.length ? [] : row.dissentSummary ? [row.dissentSummary] : []),
    ...(row.disagreements ?? []),
  ];
  return { agreeLines, disagreeLines, note: null, singleModelAssessment: null, qualified };
}

function consensusColor(score: number | null): string {
  if (score == null) return "text-cp-faint";
  if (score > 75) return "text-emerald-400";
  if (score >= 50) return "text-amber-400";
  return "text-red-400";
}

function evidenceChip(eq: string | null): { text: string; cls: string } {
  if (!eq) return { text: "—", cls: "bg-cp-raised text-cp-muted" };
  const l = eq.toLowerCase();
  if (l === "strong") return { text: "Strong", cls: "bg-emerald-900/30 text-emerald-400" };
  if (l === "weak") return { text: "Weak", cls: "bg-red-900/30 text-red-400" };
  return { text: "Mixed", cls: "bg-amber-900/30 text-amber-400" };
}

function modelHealthDisplay(mh: QueueRow["modelHealth"]): { text: string; cls: string; title: string } {
  const total = mh.ok + mh.substituted + mh.failed;
  const problems = mh.substituted + mh.failed;
  const title = `OK: ${mh.ok}, substituted: ${mh.substituted}, failed: ${mh.failed}`;
  if (total === 0) return { text: "—", cls: "text-slate-400", title };
  if (problems === 0) return { text: `${mh.ok}/${total}`, cls: "text-emerald-600 font-semibold", title };
  if (problems === 1) return { text: `${mh.ok}/${total}`, cls: "text-amber-600 font-semibold", title };
  return { text: `${mh.ok}/${total}`, cls: "text-red-600 font-semibold", title };
}

type ReviewModalMode = "blocked" | "changes_requested" | null;

export function ReviewModal(props: {
  mode: ReviewModalMode;
  row: QueueRow | null;
  onClose: () => void;
  onSubmit: (comment: string) => Promise<void>;
}) {
  const { mode, row, onClose, onSubmit } = props;
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setComment("");
    setErr(null);
    setBusy(false);
  }, [mode, row?.runId]);

  if (!mode || !row) return null;

  const isBlock = mode === "blocked";
  const title = isBlock ? "Block this run" : "Request changes on this run";
  const consensus = queueConsensusText(row, true);
  // the modal states the same version-qualified status as the queue chip.
  const statusLabel =
    row.governanceStatus === "needs_review"
      ? "Needs Review"
      : queueStatusChip(row).label;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-end justify-center bg-black/50 p-4 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="gov-review-modal-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-cp-border bg-cp-surface p-6 shadow-xl">
        <h2 id="gov-review-modal-title" className="text-lg font-bold text-cp-text">
          {title}
        </h2>
        <div className="mt-4 space-y-2 text-sm text-cp-muted">
          <p>
            <span className="font-medium text-cp-text">Run:</span>{" "}
            {truncateText(row.question, 120)}
          </p>
          <p>
            <span className="font-medium text-cp-text">Current status:</span> {statusLabel}
          </p>
          <p>
            <span className="font-medium text-cp-text">Consensus:</span> {consensus}
          </p>
        </div>
        <label className="mt-4 block text-sm font-medium text-cp-text">
          Comment (required)
          <textarea
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            rows={4}
            className="mt-1 w-full rounded-lg border border-cp-border bg-cp-raised px-3 py-2 text-sm text-cp-text shadow-sm focus:border-cp-accent focus:outline-none focus:ring-1 focus:ring-cp-accent"
            placeholder="Explain the decision for the audit trail…"
          />
        </label>
        <p className="mt-2 text-xs text-cp-muted">
          {isBlock
            ? "This will mark the run as blocked in the governance audit trail."
            : "This will keep the run in the review queue with your feedback attached."}
        </p>
        {err && <p className="mt-2 text-sm text-red-400">{err}</p>}
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-cp-border px-4 py-2 text-sm font-medium text-cp-text hover:bg-cp-raised"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!comment.trim() || busy}
            onClick={async () => {
              setBusy(true);
              setErr(null);
              try {
                await onSubmit(comment.trim());
                onClose();
              } catch (e) {
                setErr(e instanceof Error ? e.message : "Request failed");
              } finally {
                setBusy(false);
              }
            }}
            className={`rounded-lg px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 ${
              isBlock ? "bg-red-600 hover:bg-red-700" : "bg-amber-500 hover:bg-amber-600"
            }`}
          >
            {busy ? "…" : isBlock ? "Confirm Block" : "Submit Feedback"}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function GovernanceDashboard() {
  const router = useRouter();
  const { user, loading: authLoading, authReady } = useAuth();
  const { loading: planLoading, governanceDashboardEligible, governancePolicyEditable } = useUserPlan();
  const isAdminUser = governancePolicyEditable === true;

  const [tab, setTab] = useState<TabId>("queue");

  const [queueStatus, setQueueStatus] = useState<"needs_review" | "blocked" | "approved" | "all">(
    "needs_review"
  );
  const [queueRunType, setQueueRunType] = useState<"all" | "research" | "verification" | "video">("all");
  /** Last full snapshot from a single `/api/governance/queue` call (status=all; stats derived client-side). */
  /** Roadmap 4.2b — complete pending queue (status=needs_review): the only source of pending rows and count. */
  const [pendingSource, setPendingSource] = useState<PendingSource<QueueRow>>({ state: "loading" });
  /** Bounded status=all snapshot: approved/blocked history only. */
  const [historySource, setHistorySource] = useState<HistorySource<QueueRow>>({ state: "loading" });
  /** Set only when automatic loading has given up (retry budget spent). */
  const [queueError, setQueueError] = useState<string | null>(null);
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  const [queueScope, setQueueScope] = useState<GovernanceQueueScope | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const [toast, setToast] = useState<string | null>(null);
  const [reviewModal, setReviewModal] = useState<{
    mode: ReviewModalMode;
    row: QueueRow | null;
  }>({ mode: null, row: null });

  const [policy, setPolicy] = useState<GovernancePolicy | null>(null);
  const [policyBaseline, setPolicyBaseline] = useState<GovernancePolicy | null>(null);
  // D5.2A — server capability: may score-type review thresholds be changed? Fail closed until known.
  const [familyWritesEnabled, setFamilyWritesEnabled] = useState(false);
  const [policyLoading, setPolicyLoading] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policySaving, setPolicySaving] = useState(false);
  const [policyFormError, setPolicyFormError] = useState<string | null>(null);
  const [policySaveNote, setPolicySaveNote] = useState("");
  const [showPolicyNote, setShowPolicyNote] = useState(false);

  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [auditViewMode, setAuditViewMode] = useState<"recent" | "search">("recent");
  const [auditFromDate, setAuditFromDate] = useState("");
  const [auditToDate, setAuditToDate] = useState("");
  const [auditSearchRunType, setAuditSearchRunType] = useState<"all" | "claim" | "research" | "video">("all");
  const [auditInlineTrail, setAuditInlineTrail] = useState<AuditInlineTrailState>(null);

  const [approveFlash, setApproveFlash] = useState<Record<string, string>>({});

  /** Auto queue fetches only; manual Refresh resets retry counter. */
  const queueAutoFailureCountRef = useRef(0);
  /** One automatic snapshot load per queue-tab visit (per login); reset on manual Refresh. */
  const queueFetchedRef = useRef(false);
  /** One automatic audit load per audit-tab visit (per login); reset when user changes. */
  const auditFetchedRef = useRef(false);
  const MAX_QUEUE_AUTO_RETRIES = 2;
  /** Prevents duplicate POSTs to /api/governance/review (double-click / rapid actions). */
  const reviewInFlightRef = useRef<string | null>(null);
  const [reviewBusyKey, setReviewBusyKey] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(null), 2500);
  }, []);

  const loadQueueSnapshot = useCallback(
    async (options?: { manual?: boolean }) => {
      if (!user || !authReady) return;

      if (options?.manual) {
        queueFetchedRef.current = false;
        queueAutoFailureCountRef.current = 0;
        setQueueNotice(null);
      } else if (queueAutoFailureCountRef.current >= MAX_QUEUE_AUTO_RETRIES) {
        setQueueError("Queue is temporarily unavailable. Please try again later.");
        return;
      }
      setQueueError(null);
      if (!options?.manual) setQueueNotice(null);
      setPendingSource({ state: "loading" });
      setHistorySource({ state: "loading" });

      const { authedFetch } = await import("@/lib/client/authedFetch");
      // Independent loads (roadmap 4.2b): neither result can erase or stand in for the other.
      const loaded = await loadQueueSources<QueueRow>(
        (status) =>
          authedFetch(`/api/governance/queue?${new URLSearchParams({ status, runType: "all", limit: "50", offset: "0" })}`, {
            user,
            authReady,
            method: "GET",
            cache: "no-store",
          }),
        readApiErrorMessage
      );
      setPendingSource(loaded.pending);
      setHistorySource(loaded.history);
      const meta = loaded.meta;
      setQueueNotice(meta && typeof meta.queueNotice === "string" && meta.queueNotice.trim() ? meta.queueNotice : null);
      const qs = meta?.queueScope;
      setQueueScope(qs === "admin_global" || qs === "assigners" || qs === "no_assigners" ? qs : null);

      if (loaded.bothOk) queueAutoFailureCountRef.current = 0;
      else queueAutoFailureCountRef.current += 1;
      if (options?.manual) queueFetchedRef.current = true;
    },
    [user, authReady]
  );

  const queueView = useMemo(
    () => buildQueueView({ pending: pendingSource, history: historySource, status: queueStatus, runType: queueRunType }),
    [pendingSource, historySource, queueStatus, queueRunType]
  );
  const queueStats = queueView.stats;
  const displayedQueueRows = queueView.rows;
  const queueLoading = queueView.loading;
  const queueErrors = queueError ? [queueError] : queueView.errors;

  const fetchPolicy = useCallback(async () => {
    if (!user || !authReady) return;
    setPolicyLoading(true);
    setPolicyError(null);
    try {
      const { authedFetch } = await import("@/lib/client/authedFetch");
      const res = await authedFetch("/api/governance/policy", {
        user,
        authReady,
        method: "GET",
        cache: "no-store",
      });
      if (!res.ok) {
        setPolicyError(await readApiErrorMessage(res, "Could not load policy."));
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        policy?: GovernancePolicy;
        capabilities?: { familyReviewThresholdWritesEnabled?: unknown };
      };
      if (process.env.NODE_ENV !== "production") {
        console.log("[governance/policies] API response:", data);
      }
      if (data.ok && data.policy) {
        setPolicy(data.policy);
        setPolicyBaseline(data.policy);
        setFamilyWritesEnabled(data.capabilities?.familyReviewThresholdWritesEnabled === true);
        if (process.env.NODE_ENV !== "production") {
          console.log("[governance/policies] Fetched policy:", data.policy);
        }
      } else {
        setPolicyError("Could not load policy.");
      }
    } catch {
      setPolicyError("Could not load policy.");
    } finally {
      setPolicyLoading(false);
    }
  }, [user, authReady]);

  const fetchAuditRecent = useCallback(async () => {
    if (!user || !authReady) return;
    setAuditInlineTrail(null);
    setAuditLoading(true);
    setAuditError(null);
    try {
      const { authedFetch } = await import("@/lib/client/authedFetch");
      const res = await authedFetch("/api/governance/audit?limit=20", {
        user,
        authReady,
        method: "GET",
        cache: "no-store",
      });
      if (!res.ok) {
        setAuditError(await readApiErrorMessage(res, "Could not load audit log."));
        return;
      }
      const data = (await res.json()) as { ok?: boolean; events?: AuditEvent[] };
      if (process.env.NODE_ENV !== "production") {
        console.log("[audit tab] API response:", { ok: data.ok, count: data.events?.length });
      }
      if (data.ok && Array.isArray(data.events)) {
        setAuditEvents(data.events);
        setAuditViewMode("recent");
      } else {
        setAuditError("Could not load audit log.");
      }
    } catch {
      setAuditError("Could not load audit log.");
    } finally {
      setAuditLoading(false);
    }
  }, [user, authReady]);

  const runAuditDateSearch = useCallback(async () => {
    if (!user || !authReady) return;
    setAuditInlineTrail(null);
    setAuditLoading(true);
    setAuditError(null);
    try {
      const { authedFetch } = await import("@/lib/client/authedFetch");
      const from =
        auditFromDate.trim() !== "" ? new Date(auditFromDate).toISOString() : "";
      const to =
        auditToDate.trim() !== ""
          ? new Date(`${auditToDate}T23:59:59`).toISOString()
          : "";
      const q = new URLSearchParams({ limit: "50" });
      if (from) q.set("from", from);
      if (to) q.set("to", to);
      if (auditSearchRunType !== "all") q.set("runType", auditSearchRunType);
      const res = await authedFetch(`/api/governance/audit?${q}`, {
        user,
        authReady,
        method: "GET",
        cache: "no-store",
      });
      if (!res.ok) {
        setAuditError(await readApiErrorMessage(res, "Search failed."));
        return;
      }
      const data = (await res.json()) as { ok?: boolean; events?: AuditEvent[] };
      if (data.ok && Array.isArray(data.events)) {
        setAuditEvents(data.events);
        setAuditViewMode("search");
      } else {
        setAuditError("Search failed.");
      }
    } catch {
      setAuditError("Search failed.");
    } finally {
      setAuditLoading(false);
    }
  }, [user, authReady, auditFromDate, auditToDate, auditSearchRunType]);

  useEffect(() => {
    if (tab !== "queue" || !user || !authReady || queueFetchedRef.current) return;
    queueFetchedRef.current = true;
    void loadQueueSnapshot();
  }, [tab, user, authReady, loadQueueSnapshot]);

  useEffect(() => {
    if (tab === "policies" && user && authReady) {
      void fetchPolicy();
    }
  }, [tab, user, authReady, fetchPolicy]);

  useEffect(() => {
    if (tab !== "policies" || process.env.NODE_ENV === "production") return;
    console.log("[governance/policies] Loading:", policyLoading, "Error:", policyError, "policy:", policy);
  }, [tab, policyLoading, policyError, policy]);

  /* Auto-load recent audit events when the Audit tab is active (no runId required). */
  useEffect(() => {
    if (tab !== "audit" || !user || !authReady || auditFetchedRef.current) return;
    auditFetchedRef.current = true;
    void fetchAuditRecent();
  }, [tab, user, authReady, fetchAuditRecent]);

  useEffect(() => {
    if (tab !== "audit") setAuditInlineTrail(null);
  }, [tab]);

  useEffect(() => {
    if (authLoading || !authReady) return;
    if (!user) {
      router.push("/login");
    }
  }, [authLoading, authReady, user, router]);

  useEffect(() => {
    queueAutoFailureCountRef.current = 0;
    queueFetchedRef.current = false;
    auditFetchedRef.current = false;
    setQueueError(null);
    setQueueNotice(null);
  }, [user?.uid]);

  const policyDirty = useMemo(() => {
    if (!policy || !policyBaseline) return false;
    return JSON.stringify(policy) !== JSON.stringify(policyBaseline);
  }, [policy, policyBaseline]);

  const policyValidationError = useMemo(() => {
    if (!policy) return null;
    // D5.2A — the legacy approval value is read-only and decides nothing, so it no
    // longer constrains the review threshold. Score-type overrides must be 0–100.
    if (!isValidReviewThresholdValue(policy.minConsensusToAvoidReview)) {
      return "Default review threshold must be a number between 0 and 100.";
    }
    for (const value of Object.values(policy.scoreFamilyReviewThresholds ?? {})) {
      if (!isValidReviewThresholdValue(value)) {
        return "Score-type review thresholds must be numbers between 0 and 100 (leave blank to use the default).";
      }
    }
    if (policy.sensitiveDomainsEnabled) {
      if (policy.sensitiveMinConsensusToApprove < policy.sensitiveMinConsensusToAvoidReview) {
        return "Sensitive approval threshold must be ≥ sensitive review threshold.";
      }
    }
    return null;
  }, [policy]);

  const updateRowAfterReview = (row: QueueRow, newStatus: QueueRow["governanceStatus"], comment: string) => {
    const updated: QueueRow = {
      ...row,
      governanceStatus: newStatus,
      governanceReviewedBy: user?.uid,
      governanceReviewedAt: new Date().toISOString(),
      governanceReviewComment: comment,
      // the local copy cannot establish the version; shown unverified until the queue is re-read.
      governanceVersionState: undefined,
    };
    const next = applyLocalReview(pendingSource, historySource, row, updated);
    setPendingSource(next.pending);
    setHistorySource(next.history);
  };

  const submitReview = async (
    row: QueueRow,
    action: "approved" | "blocked" | "changes_requested",
    comment: string
  ) => {
    if (!user || !authReady) throw new Error("Sign in required.");
    const k = `${row.collection}:${row.runId}`;
    if (reviewInFlightRef.current) {
      throw new Error("A review is already in progress. Please wait.");
    }
    reviewInFlightRef.current = k;
    setReviewBusyKey(k);
    try {
      const { authedFetch } = await import("@/lib/client/authedFetch");
      const res = await authedFetch("/api/governance/review", {
        user,
        authReady,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Research: names the exact report version this row was built from; the server refuses the decision if it changed.
        body: JSON.stringify(governanceReviewRequestBody(row, action, comment)),
      });
      if (!res.ok) {
        throw new Error(await readApiErrorMessage(res, "Review action failed."));
      }
      const data = (await res.json()) as { newStatus?: string };
      const ns = (data.newStatus as QueueRow["governanceStatus"]) || row.governanceStatus;
      updateRowAfterReview(row, ns, comment);
      if (action === "approved") {
        setApproveFlash((f) => ({ ...f, [k]: "Approved by you just now" }));
        window.setTimeout(() => {
          setApproveFlash((f) => {
            const n = { ...f };
            delete n[k];
            return n;
          });
        }, 8000);
      }
      showToast("Updated");
    } finally {
      if (reviewInFlightRef.current === k) reviewInFlightRef.current = null;
      setReviewBusyKey((cur) => (cur === k ? null : cur));
    }
  };

  const handleApproveRow = async (row: QueueRow) => {
    try {
      await submitReview(
        row,
        "approved",
        "Approved via governance dashboard"
      );
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Approve failed");
    }
  };

  const policyPatchPayload = (): Record<string, unknown> => {
    if (!policy || !policyBaseline) return {};
    return buildPolicyPatch(policy, policyBaseline);
  };

  const savePolicy = async () => {
    if (!user || !authReady || !policy || !isAdminUser) return;
    if (policyValidationError) {
      setPolicyFormError(policyValidationError);
      return;
    }
    const patch = policyPatchPayload();
    if (Object.keys(patch).length === 0) return;
    setPolicySaving(true);
    setPolicyFormError(null);
    try {
      const { authedFetch } = await import("@/lib/client/authedFetch");
      const body: Record<string, unknown> = { ...patch };
      if (policySaveNote.trim()) body.comment = policySaveNote.trim();
      const res = await authedFetch("/api/governance/policy", {
        user,
        authReady,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const msg = await readApiErrorMessage(res, "Could not save policy.");
        setPolicyFormError(msg);
        return;
      }
      const data = (await res.json()) as { ok?: boolean; policy?: GovernancePolicy };
      if (data.ok && data.policy) {
        setPolicy(data.policy);
        setPolicyBaseline(data.policy);
        setPolicySaveNote("");
        setShowPolicyNote(false);
        showToast(`Policy updated to v${data.policy.policyVersion}`);
      }
    } finally {
      setPolicySaving(false);
    }
  };

  const toggleAuditInlineTrail = useCallback(
    async (ev: AuditEvent) => {
      if (!user || !authReady) return;
      const target = auditTrailTarget(ev);
      if (!target) return;
      const { runId, collection: coll } = target;

      if (auditInlineTrail?.eventId === ev.id) {
        setAuditInlineTrail(null);
        return;
      }

      setAuditInlineTrail({
        eventId: ev.id,
        runId,
        collection: coll,
        events: [],
        loading: true,
        error: null,
      });

      try {
        const { authedFetch } = await import("@/lib/client/authedFetch");
        const q = new URLSearchParams({ runId, collection: coll, limit: "100" });
        const res = await authedFetch(`/api/governance/audit?${q}`, {
          user,
          authReady,
          method: "GET",
          cache: "no-store",
        });
        if (!res.ok) {
          const errMsg = await readApiErrorMessage(res, "Could not load run events.");
          setAuditInlineTrail((cur) =>
            cur?.eventId === ev.id ? { ...cur, loading: false, error: errMsg } : cur
          );
          return;
        }
        const data = (await res.json()) as { ok?: boolean; events?: AuditEvent[] };
        const evs = (data.events ?? []).slice().sort((a, b) => a.at.localeCompare(b.at));
        setAuditInlineTrail((cur) =>
          cur?.eventId === ev.id ? { ...cur, events: evs, loading: false, error: null } : cur
        );
      } catch {
        setAuditInlineTrail((cur) =>
          cur?.eventId === ev.id
            ? { ...cur, loading: false, error: "Could not load run events." }
            : cur
        );
      }
    },
    [user, authReady, auditInlineTrail?.eventId]
  );

  if (authLoading || !authReady) {
    return (
      <div className="mx-auto max-w-6xl px-4 py-8">
        <BackToPanelNav className="mb-8" />
        <div className="py-12 text-center text-cp-muted">
          <span className="inline-block h-8 w-8 animate-spin rounded-full border-2 border-cp-accent border-t-transparent" />
          <p className="mt-4 text-sm">Loading…</p>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="mx-auto max-w-6xl px-4 py-8">
        <BackToPanelNav className="mb-8" />
        <div className="py-8 text-center text-cp-muted">
          <p className="text-sm">Redirecting to sign in…</p>
          <p className="mt-4 text-sm">
            <Link href="/login" className="font-semibold text-cp-accent underline hover:text-sky-700">
              Go to sign in
            </Link>
          </p>
        </div>
      </div>
    );
  }

  if (!planLoading && !governanceDashboardEligible) {
    return (
      <div className="mx-auto max-w-lg px-4 py-8">
        <BackToPanelNav className="mb-6" />
        <div className="rounded-2xl border border-cp-border bg-cp-surface p-8 shadow-md">
          <div className="text-4xl" aria-hidden>
            📊
          </div>
          <h1 className="mt-4 text-xl font-bold text-cp-text">Governance Dashboard</h1>
          <p className="mt-3 text-sm leading-relaxed text-cp-text">
            Governance features are available on the 5-Model plan.
          </p>
          <p className="mt-2 text-sm leading-relaxed text-cp-muted">
            Get policy enforcement, review queue, and audit trails to govern how your team uses AI research and
            claims.
          </p>
          <ul className="mt-5 space-y-2 text-left text-sm text-cp-text">
            <li className="flex gap-2">
              <span className="font-semibold text-emerald-400">✓</span>
              <span>Configure consensus thresholds for governance review</span>
            </li>
            <li className="flex gap-2">
              <span className="font-semibold text-emerald-400">✓</span>
              <span>Flag weak evidence and disputed claims for review</span>
            </li>
            <li className="flex gap-2">
              <span className="font-semibold text-emerald-400">✓</span>
              <span>Review and approve team runs before they&apos;re acted on</span>
            </li>
            <li className="flex gap-2">
              <span className="font-semibold text-emerald-400">✓</span>
              <span>Export audit trails for compliance</span>
            </li>
            <li className="flex gap-2">
              <span className="font-semibold text-emerald-400">✓</span>
              <span>Detect sensitive domains (legal, medical, financial)</span>
            </li>
          </ul>
          <Link
            href="/pricing"
            className="mt-8 inline-flex w-full items-center justify-center rounded-lg bg-cp-accent px-5 py-3 text-sm font-semibold text-cp-bg shadow-sm hover:bg-amber-400"
          >
            Upgrade to 5-Model Plan →
          </Link>
        </div>
      </div>
    );
  }

  const tabBtn = (id: TabId, label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === id}
      onClick={() => {
        setTab(id);
      }}
      className={`inline-flex flex-1 items-center justify-center gap-2 rounded-xl border-2 px-5 py-3.5 text-lg font-bold tracking-tight transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-cp-accent md:text-xl sm:min-w-[160px] sm:flex-none ${
        tab === id
          ? "border-cp-accent bg-cp-accent text-cp-bg shadow-md ring-2 ring-cp-accent/30"
          : "border-cp-border bg-cp-surface text-cp-text/70 shadow-sm hover:border-cp-accent/50 hover:bg-cp-raised hover:text-cp-text"
      }`}
    >
      {label}
    </button>
  );

  return (
    <div className="mx-auto max-w-6xl px-4 py-8 pb-24">
      {toast && (
        <div className="fixed bottom-6 left-1/2 z-[110] -translate-x-1/2 rounded-full bg-slate-900 px-4 py-2 text-sm text-white shadow-lg">
          {toast}
        </div>
      )}

      <BackToPanelNav className="mb-6" />

      <header className="mb-8 border-b border-cp-border pb-6">
        <h1 className="text-2xl font-bold text-cp-text md:text-3xl">Governance Dashboard</h1>
        <p className="mt-2 text-cp-text/75">
          Review runs, manage policies, and track governance activity
        </p>
      </header>

      <div
        className="mb-8 rounded-xl border-2 border-cp-border bg-cp-raised p-2 shadow-sm"
        role="tablist"
      >
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          {tabBtn("queue", "Review Queue")}
          {tabBtn("policies", "Policies")}
          {tabBtn("audit", "Audit Log")}
        </div>
      </div>

      {tab === "queue" && (
        <div className="space-y-6">
          <div className="flex flex-wrap gap-6 rounded-xl border border-cp-border bg-cp-surface p-4 text-sm shadow-sm">
            <div>
              <span className="text-cp-text/75">Needs Review:</span>{" "}
              <span className="font-bold text-amber-400">
                {queueLoading ? "…" : (queueStats.needs ?? "—")}
              </span>
            </div>
            <div>
              <span className="text-cp-text/75">Blocked:</span>{" "}
              <span className="font-bold text-red-400">{queueLoading ? "…" : (queueStats.blocked ?? "—")}</span>
            </div>
            <div>
              {/* a count of recorded approvals, not of approvals verified for each report's current version. */}
              <span className="text-cp-text/75" title="Recorded approvals, including approvals not verified for the current report version">Approved (recorded):</span>{" "}
              <span className="font-bold text-emerald-400">
                {queueLoading ? "…" : (queueStats.approved ?? "—")}
              </span>
            </div>
            <div>
              <span className="text-cp-text/75">Total:</span>{" "}
              <span className="font-bold text-cp-text">
                {queueLoading ? "…" : (queueStats.total ?? "—")}
              </span>
            </div>
          </div>

          {queueNotice && (
            <div className="rounded-xl border border-sky-800/50 bg-sky-900/20 px-4 py-3 text-sm text-sky-300 shadow-sm">
              {queueNotice}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm text-cp-text">
              Status
              <select
                value={queueStatus}
                onChange={(e) =>
                  setQueueStatus(e.target.value as typeof queueStatus)
                }
                className="rounded-lg border border-cp-border bg-cp-raised px-2 py-1.5 text-sm text-cp-text"
              >
                <option value="needs_review">Needs Review</option>
                <option value="blocked">Blocked</option>
                <option value="approved">Approved</option>
                <option value="all">All</option>
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm text-cp-text">
              Type
              <select
                value={queueRunType}
                onChange={(e) =>
                  setQueueRunType(e.target.value as typeof queueRunType)
                }
                className="rounded-lg border border-cp-border bg-cp-raised px-2 py-1.5 text-sm text-cp-text"
              >
                <option value="all">All</option>
                <option value="research">Research</option>
                <option value="verification">Claims</option>
                <option value="video">Video</option>
              </select>
            </label>
            <button
              type="button"
              onClick={() => void loadQueueSnapshot({ manual: true })}
              className="rounded-lg border border-cp-border bg-cp-raised px-3 py-1.5 text-sm font-medium text-cp-text hover:bg-cp-surface"
            >
              ↻ Refresh
            </button>
          </div>

          {queueView.pendingNote && !queueLoading && (
            <p className="text-sm text-cp-muted" data-testid="pending-shown-note">
              {queueView.pendingNote}
            </p>
          )}

          {queueErrors.length > 0 && (
            <div className="rounded-lg border border-red-800/50 bg-red-900/20 px-4 py-3 text-sm text-red-400">
              {queueErrors.join(" ")}{" "}
              <button
                type="button"
                className="font-semibold underline"
                onClick={() => void loadQueueSnapshot({ manual: true })}
              >
                Retry
              </button>
            </div>
          )}

          <div className="overflow-x-auto rounded-xl border border-cp-border bg-cp-surface shadow-sm">
            {queueLoading ? (
              <div className="space-y-2 p-4">
                {[1, 2, 3, 4, 5].map((i) => (
                  <div key={i} className="h-10 animate-pulse rounded bg-cp-raised" />
                ))}
              </div>
            ) : displayedQueueRows.length === 0 ? (
              <p className="p-8 text-center text-sm text-cp-text/70">
                {queueTableEmptyCopy({
                  snapshotLen:
                    (pendingSource.state === "ok" ? pendingSource.rows.length : 0) +
                    (historySource.state === "ok" ? historySource.rows.length : 0),
                  displayedLen: displayedQueueRows.length,
                  queueScope,
                  isAdminUser,
                  queueStatus,
                  queueRunType,
                })}
              </p>
            ) : (
              <table className="min-w-full divide-y divide-cp-border text-left text-sm">
                <thead className="bg-cp-raised text-xs font-semibold uppercase tracking-wide text-cp-text/70">
                  <tr>
                    <th className="px-3 py-2">Status</th>
                    <th className="hidden px-3 py-2 md:table-cell">User</th>
                    <th className="px-3 py-2">Query/Claim</th>
                    <th className="px-3 py-2">Type</th>
                    <th className="px-3 py-2">Consensus</th>
                    <th className="hidden px-3 py-2 md:table-cell">Evidence</th>
                    <th className="hidden px-3 py-2 md:table-cell">Models</th>
                    <th className="hidden px-3 py-2 md:table-cell">Reasons</th>
                    <th className="px-3 py-2">Time</th>
                    <th className="px-3 py-2">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-cp-border">
                  {displayedQueueRows.map((row) => {
                    const chip = queueStatusChip(row);
                    const mh = modelHealthDisplay(row.modelHealth);
                    const ev = evidenceChip(queuePresentedEvidenceQuality(row));
                    const exp = expanded.has(`${row.collection}:${row.runId}`);
                    const reasons = row.governanceReasons ?? [];
                    const firstReason = reasons[0] ?? "—";
                    const more = reasons.length > 1 ? ` (+${reasons.length - 1} more)` : "";
                    return (
                      <FragmentRow
                        key={`${row.collection}:${row.runId}`}
                        row={row}
                        currentUserUid={user?.uid}
                        currentUserEmail={user?.email}
                        chip={chip}
                        mh={mh}
                        ev={ev}
                        exp={exp}
                        firstReason={firstReason}
                        more={more}
                        consensusColor={consensusColor}
                        expanded={expanded}
                        setExpanded={setExpanded}
                        approveHint={approveFlash[`${row.collection}:${row.runId}`]}
                        reviewBusyKey={reviewBusyKey}
                        onApprove={() => void handleApproveRow(row)}
                        onBlock={() => setReviewModal({ mode: "blocked", row })}
                        onChanges={() => setReviewModal({ mode: "changes_requested", row })}
                      />
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {tab === "policies" && (
        <div className="space-y-6">
          {policyError && (
            <div className="rounded-lg border border-red-800/50 bg-red-900/20 px-4 py-3 text-sm text-red-400">
              Failed to load policy.{" "}
              <button type="button" className="font-semibold underline" onClick={() => void fetchPolicy()}>
                Retry
              </button>
            </div>
          )}
          {policyLoading ? (
            <div className="space-y-2">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-24 animate-pulse rounded-xl bg-cp-raised" />
              ))}
            </div>
          ) : policy ? (
            <>
              {!isAdminUser && (
                <p className="rounded-lg border border-amber-700/50 bg-amber-900/20 px-4 py-3 text-sm text-amber-300">
                  Only admins can modify governance policies. You have read-only access.
                </p>
              )}
              <div className="space-y-6">
                <ScoreTypeThresholdsSection
                  policy={policy}
                  isAdminUser={isAdminUser}
                  familyWritesEnabled={familyWritesEnabled}
                  onChange={(next) => setPolicy(next)}
                />

                <section className="rounded-xl border border-cp-border bg-cp-surface p-6 shadow-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-lg font-semibold text-cp-text">Sensitive Domain Detection</h2>
                    <label className="flex items-center gap-2 text-sm font-medium text-cp-text">
                      <input
                        type="checkbox"
                        disabled={!isAdminUser}
                        checked={policy.sensitiveDomainsEnabled}
                        onChange={(e) =>
                          setPolicy((p) =>
                            p ? { ...p, sensitiveDomainsEnabled: e.target.checked } : p
                          )
                        }
                      />
                      ON/OFF
                    </label>
                  </div>
                  <p className="mt-2 text-sm text-cp-text/75">
                    Apply stricter thresholds for legal, medical, and financial queries. These apply to every score
                    type.
                  </p>
                  <div
                    className={`mt-4 grid gap-4 sm:grid-cols-2 ${!policy.sensitiveDomainsEnabled ? "opacity-40" : ""}`}
                  >
                    <label className="text-sm text-cp-text">
                      Approval threshold
                      <input
                        type="number"
                        min={0}
                        max={100}
                        disabled={!isAdminUser || !policy.sensitiveDomainsEnabled}
                        value={policy.sensitiveMinConsensusToApprove}
                        onChange={(e) =>
                          setPolicy((p) =>
                            p ? { ...p, sensitiveMinConsensusToApprove: Number(e.target.value) } : p
                          )
                        }
                        className="mt-1 w-full rounded-lg border border-cp-border bg-cp-raised px-3 py-2 text-cp-text disabled:opacity-50"
                      />
                    </label>
                    <label className="text-sm text-cp-text">
                      Additional-reason threshold
                      <input
                        type="number"
                        min={0}
                        max={100}
                        disabled={!isAdminUser || !policy.sensitiveDomainsEnabled}
                        value={policy.sensitiveMinConsensusToAvoidReview}
                        onChange={(e) =>
                          setPolicy((p) =>
                            p ? { ...p, sensitiveMinConsensusToAvoidReview: Number(e.target.value) } : p
                          )
                        }
                        className="mt-1 w-full rounded-lg border border-cp-border bg-cp-raised px-3 py-2 text-cp-text disabled:opacity-50"
                      />
                    </label>
                  </div>
                  <p className="mt-3 text-xs text-cp-text/70" data-testid="sensitive-threshold-help">
                    A sensitive-domain run scoring below the approval threshold goes to the Review Queue. A score
                    below the additional-reason threshold adds a second reason to the decision, but does not by
                    itself change the outcome under current rules.
                  </p>
                </section>

                <section className="rounded-xl border border-cp-border bg-cp-surface p-6 shadow-sm">
                  <h2 className="text-lg font-semibold text-cp-text">Evidence &amp; Model Quality</h2>
                  <div className="mt-4 space-y-3 text-sm text-cp-text">
                    {(
                      [
                        ["reviewIfEvidenceQualityWeak", "Flag if evidence quality is weak"],
                        [
                          "blockIfSourceBackedMissingSources",
                          "Block if source-backed run has missing sources",
                        ],
                        ["reviewIfAnyModelSubstituted", "Flag if any model was substituted"],
                        ["reviewIfAnyModelFailed", "Flag if any model failed"],
                      ] as const
                    ).map(([key, label]) => (
                      <label key={key} className="flex items-start gap-2">
                        <input
                          type="checkbox"
                          disabled={!isAdminUser}
                          className="mt-1"
                          checked={!!policy[key]}
                          onChange={(e) =>
                            setPolicy((p) => (p ? { ...p, [key]: e.target.checked } : p))
                          }
                        />
                        <span>{label}</span>
                      </label>
                    ))}
                  </div>
                </section>

                <section className="rounded-xl border border-cp-border bg-cp-surface p-6 shadow-sm">
                  <h2 className="text-lg font-semibold text-cp-text">
                    Claim verdicts that require review
                  </h2>
                  <div className="mt-4 space-y-2 text-sm">
                    {VERDICTS.map(({ key, label }) => (
                      <label key={key} className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          disabled={!isAdminUser}
                          checked={policy.reviewIfVerificationVerdictIn.includes(key)}
                          onChange={(e) => {
                            setPolicy((p) => {
                              if (!p) return p;
                              const set = new Set(p.reviewIfVerificationVerdictIn);
                              if (e.target.checked) set.add(key);
                              else set.delete(key);
                              return {
                                ...p,
                                reviewIfVerificationVerdictIn: Array.from(set),
                              };
                            });
                          }}
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                  <p className="mt-3 text-xs text-cp-text/70">
                    Claims with these verdicts will be sent to the Review Queue.
                  </p>
                </section>
              </div>

              {(policyFormError || policyValidationError) && (
                <p className="text-sm text-red-600">{policyFormError || policyValidationError}</p>
              )}

              <div className="sticky bottom-0 z-10 flex flex-col gap-3 border-t border-cp-border bg-cp-surface/95 py-4 backdrop-blur sm:flex-row sm:items-center sm:justify-between">
                <div className="text-sm text-cp-muted">
                  Policy version:{" "}
                  <span className="rounded-md bg-cp-raised px-2 py-0.5 font-mono text-xs font-semibold text-cp-text">
                    v{policy.policyVersion}
                  </span>
                </div>
                {isAdminUser && (
                  <div className="flex flex-col gap-2 sm:items-end">
                    {showPolicyNote && (
                      <label className="w-full max-w-md text-xs text-cp-muted">
                        Add a note about this change (optional)
                        <input
                          value={policySaveNote}
                          onChange={(e) => setPolicySaveNote(e.target.value)}
                          className="mt-1 w-full rounded border border-cp-border bg-cp-raised px-2 py-1 text-sm text-cp-text"
                        />
                      </label>
                    )}
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => setShowPolicyNote((s) => !s)}
                        className="rounded-lg border border-cp-border px-3 py-2 text-sm text-cp-text hover:bg-cp-raised"
                      >
                        {showPolicyNote ? "Hide note" : "Add note"}
                      </button>
                      <button
                        type="button"
                        disabled={!policyDirty || !!policyValidationError || policySaving}
                        onClick={() => void savePolicy()}
                        className="rounded-lg bg-sky-600 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
                      >
                        {policySaving ? "Saving…" : "Save Policy"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="rounded-lg border border-cp-border bg-cp-raised px-4 py-6 text-center text-sm text-cp-muted">
              {policyError
                ? "Policy data did not load. Use Retry above or check the browser Network tab for /api/governance/policy."
                : "No policy data yet. Try Refresh or sign in again."}
            </div>
          )}
        </div>
      )}

      {tab === "audit" && (
        <div className="rounded-xl border border-cp-border bg-cp-surface p-4 shadow-sm sm:p-6">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <h2 className="text-lg font-semibold text-cp-text">
              {auditViewMode === "search" ? "Search results" : "Recent Governance Activity"}
            </h2>
            <div className="flex flex-wrap items-center gap-3">
              {auditViewMode === "search" ? (
                <button
                  type="button"
                  disabled={auditLoading}
                  onClick={() => void fetchAuditRecent()}
                  className="text-sm font-semibold text-cp-accent hover:underline disabled:opacity-50"
                >
                  Clear search / Show recent
                </button>
              ) : null}
              <button
                type="button"
                disabled={auditLoading}
                onClick={() =>
                  void (auditViewMode === "search" ? runAuditDateSearch() : fetchAuditRecent())
                }
                className="self-start text-sm font-semibold text-cp-accent hover:underline disabled:opacity-50"
              >
                Refresh
              </button>
            </div>
          </div>
          <p className="mt-1 text-sm text-cp-text/75">
            {auditViewMode === "search"
              ? "Events matching your date range and type filter (your review decisions and policy updates you applied)."
              : "Latest review decisions and policy updates (scoped to your governance access)."}
          </p>
          {auditError && (
            <div className="mt-4 rounded-lg border border-red-800/50 bg-red-900/20 px-4 py-3 text-sm text-red-400">
              {auditViewMode === "search" ? "Search failed. " : "Failed to load audit log. "}
              <button
                type="button"
                className="font-semibold underline"
                onClick={() =>
                  void (auditViewMode === "search" ? runAuditDateSearch() : fetchAuditRecent())
                }
              >
                Retry
              </button>
            </div>
          )}
          {auditLoading ? (
            <div className="mt-6 space-y-2">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-20 animate-pulse rounded-xl bg-cp-raised" />
              ))}
            </div>
          ) : auditEvents.length === 0 ? (
            <p className="mt-6 rounded-xl border border-cp-border bg-cp-raised p-8 text-center text-sm text-cp-text/70">
              {auditViewMode === "search"
                ? "No events matched your search."
                : "No governance activity yet. Approve or block a run from the Review Queue."}
            </p>
          ) : (
            <ul className="mt-6 space-y-4">
              {auditEvents.map((ev) => (
                <AuditLogEventCard
                  key={ev.id}
                  ev={ev}
                  inlineTrail={auditInlineTrail}
                  onToggleTrail={() => void toggleAuditInlineTrail(ev)}
                  viewer={{ uid: user?.uid, email: user?.email }}
                />
              ))}
            </ul>
          )}

          <div className="my-8 border-t border-cp-border" aria-hidden />

          <h3 className="text-sm font-semibold text-cp-text">Search past events</h3>
          <p className="mt-1 text-sm text-cp-text/75">
            Filter by date range and run type. Results replace the list above until you clear the search.
          </p>
          <div className="mt-4 flex flex-col gap-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium text-cp-text">From</span>
                <input
                  type="date"
                  value={auditFromDate}
                  onChange={(e) => setAuditFromDate(e.target.value)}
                  className="rounded-lg border border-cp-border bg-cp-raised px-3 py-2 text-sm text-cp-text"
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium text-cp-text">To</span>
                <input
                  type="date"
                  value={auditToDate}
                  onChange={(e) => setAuditToDate(e.target.value)}
                  className="rounded-lg border border-cp-border bg-cp-raised px-3 py-2 text-sm text-cp-text"
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span className="font-medium text-cp-text">Type</span>
                <select
                  value={auditSearchRunType}
                  onChange={(e) =>
                    setAuditSearchRunType(e.target.value as "all" | "claim" | "research" | "video")
                  }
                  className="rounded-lg border border-cp-border bg-cp-raised px-3 py-2 text-sm text-cp-text"
                >
                  <option value="all">All</option>
                  <option value="claim">Claims only</option>
                  <option value="research">Research only</option>
                  <option value="video">Video only</option>
                </select>
              </label>
              <button
                type="button"
                disabled={auditLoading}
                onClick={() => void runAuditDateSearch()}
                className="rounded-lg bg-sky-600 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-700 disabled:opacity-50 sm:mb-0.5"
              >
                Search
              </button>
            </div>
          </div>
        </div>
      )}

      <ReviewModal
        mode={reviewModal.mode}
        row={reviewModal.row}
        onClose={() => setReviewModal({ mode: null, row: null })}
        onSubmit={async (comment) => {
          if (!reviewModal.row || !reviewModal.mode) return;
          await submitReview(reviewModal.row, reviewModal.mode, comment);
        }}
      />
    </div>
  );
}

/** A research row with no decidable content reference (not finished, not synthesized, or too large to verify). */
export const UNDECIDABLE_REPORT_TEXT =
  "Can't be decided: this report isn't finished, has no synthesis yet, or is too large to verify. The owner can generate the synthesis or re-run the research.";
/** Policy reasons note: the shared legacy wording, keyed by the server-computed reasons binding. */
export { legacyPolicyReasonsNote };

export function FragmentRow(props: {
  row: QueueRow;
  currentUserUid?: string;
  currentUserEmail?: string | null;
  chip: { wrap: string; label: string };
  mh: { text: string; cls: string; title: string };
  ev: { text: string; cls: string };
  exp: boolean;
  firstReason: string;
  more: string;
  consensusColor: (n: number | null) => string;
  expanded: Set<string>;
  setExpanded: Dispatch<SetStateAction<Set<string>>>;
  approveHint?: string;
  reviewBusyKey: string | null;
  onApprove: () => void;
  onBlock: () => void;
  onChanges: () => void;
}) {
  const {
    row,
    currentUserUid,
    currentUserEmail,
    chip,
    mh,
    ev,
    exp,
    firstReason,
    more,
    consensusColor,
    expanded,
    setExpanded,
    approveHint,
    reviewBusyKey,
    onApprove,
    onBlock,
    onChanges,
  } = props;
  const key = `${row.collection}:${row.runId}`;
  const reviewBusyThisRow = reviewBusyKey === key;
  const { isSelf, full: userFullLabel, displayShort: userDisplayShort } = queueRowUserPresentation(
    row,
    currentUserUid,
    currentUserEmail
  );

  return (
    <>
      <tr
        className={`cursor-pointer hover:bg-cp-raised ${isSelf ? "bg-sky-900/10" : ""}`}
        onClick={(e) => {
          const t = e.target as HTMLElement;
          if (t.closest("button,a")) return;
          setExpanded((prev) => {
            const n = new Set(prev);
            if (n.has(key)) n.delete(key);
            else n.add(key);
            return n;
          });
        }}
      >
        <td className="px-3 py-2">
          <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${chip.wrap}`}>
            {chip.label}
          </span>
        </td>
        <td
          className={`hidden max-w-[160px] px-3 py-2 md:table-cell ${isSelf ? "bg-sky-900/10" : ""}`}
          title={isSelf ? `You (${userFullLabel})` : userFullLabel}
        >
          {isSelf ? (
            <span className="inline-flex rounded-full bg-sky-900/40 px-2 py-0.5 text-xs font-semibold text-sky-300">
              You
            </span>
          ) : (
            <span className="block truncate font-medium text-cp-text">{userDisplayShort}</span>
          )}
        </td>
        <td className="max-w-[200px] px-3 py-2 text-cp-text" title={row.question}>
          <div className="mb-1 flex flex-wrap items-center gap-2 md:hidden">
            {isSelf ? (
              <span className="inline-flex rounded-full bg-sky-900/40 px-2 py-0.5 text-xs font-semibold text-sky-300">
                You
              </span>
            ) : (
              <span
                className="max-w-[min(100%,14rem)] truncate rounded-md bg-cp-raised px-2 py-0.5 text-xs font-medium text-cp-text"
                title={userFullLabel}
              >
                {userDisplayShort}
              </span>
            )}
          </div>
          {truncateText(row.question, 80)}
        </td>
        <td className="px-3 py-2">
          {row.runType === "video" ? (
            <span className="inline-flex rounded-full bg-indigo-100 px-2 py-0.5 text-xs font-medium text-indigo-800">
              VIDEO
            </span>
          ) : (
            <span
              className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-medium ${
                row.runType === "research"
                  ? "border-sky-400 text-sky-800"
                  : "border-purple-400 text-purple-800"
              }`}
            >
              {row.runType === "research" ? "RESEARCH" : "CLAIM"}
            </span>
          )}
        </td>
        <td className={`px-3 py-2 font-semibold ${consensusColor(queuePresentedScore(row))}`}>
          {row.consensusWithheld ? (
            <span className="text-xs font-normal text-cp-muted">{queueConsensusText(row, false)}</span>
          ) : (
            queueConsensusText(row, false)
          )}
        </td>
        <td className="hidden px-3 py-2 md:table-cell">
          <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${ev.cls}`}>
            {ev.text}
          </span>
        </td>
        <td className={`hidden px-3 py-2 font-medium md:table-cell ${mh.cls}`} title={mh.title}>
          {mh.text}
        </td>
        <td className="hidden max-w-[180px] px-3 py-2 text-xs text-cp-muted md:table-cell">
          {firstReason}
          {more && <span className="text-cp-faint">{more}</span>}
          {row.governanceReasonsBinding === "earlier_version" ? (
            <span className="block text-xs text-cp-faint">(earlier version)</span>
          ) : null}
        </td>
        <td className="whitespace-nowrap px-3 py-2 text-cp-muted">
          {formatRelativeTime(row.createdAt)}
        </td>
        <td className="px-3 py-2">
          {row.governanceStatus === "approved" ? (
            <div className="text-xs text-cp-muted">
              {approveHint ? (
                <span className="font-medium text-emerald-400">{approveHint}</span>
              ) : row.reviewBinding === "content_changed" ? (
                <span>Content changed since review — new review required</span>
              ) : row.governanceReviewedAt ? (
                <span>
                  Reviewed · {formatRelativeTime(row.governanceReviewedAt)}
                  {row.reviewBinding === "unbound" || (row.collection === "runs" && row.governanceVersionState !== "verified") ? " · not tied to a verified report version" : ""}
                </span>
              ) : (
                // the same version-qualified label as the status chip — never a plain "Approved" for an
                // approval not verified for this version.
                <span>{queueStatusChip(row).label}</span>
              )}
            </div>
          ) : row.collection === "runs" && !row.reviewContent ? (
            <div className="text-xs text-cp-muted" data-testid="queue-undecidable">
              {UNDECIDABLE_REPORT_TEXT}
            </div>
          ) : (
            <div className="flex flex-wrap gap-1">
              <button
                type="button"
                title="Approve"
                disabled={Boolean(reviewBusyKey)}
                aria-busy={reviewBusyThisRow}
                onClick={(e) => {
                  e.stopPropagation();
                  onApprove();
                }}
                className="rounded bg-emerald-600 px-2 py-1 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {reviewBusyThisRow ? "…" : "✓"}
              </button>
              <button
                type="button"
                title="Block"
                disabled={Boolean(reviewBusyKey)}
                onClick={(e) => {
                  e.stopPropagation();
                  onBlock();
                }}
                className="rounded bg-red-600 px-2 py-1 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
              >
                ✗
              </button>
              <button
                type="button"
                title="Request changes"
                disabled={Boolean(reviewBusyKey)}
                onClick={(e) => {
                  e.stopPropagation();
                  onChanges();
                }}
                className="rounded bg-amber-500 px-2 py-1 text-xs font-semibold text-white hover:bg-amber-600 disabled:opacity-50"
              >
                ↻
              </button>
            </div>
          )}
        </td>
      </tr>
      {exp && (
        <tr className="bg-cp-raised">
          <td colSpan={10} className="px-4 py-4 text-sm text-cp-muted">
            <p className="font-medium text-cp-text">Run owner</p>
            <p className="mt-1 text-cp-text">
              {isSelf ? (
                <>
                  <span className="font-semibold text-sky-400">You</span>
                  {userFullLabel && userFullLabel !== "—" && (
                    <span className="text-cp-muted"> · {userFullLabel}</span>
                  )}
                </>
              ) : (
                <>
                  <span className="break-all font-medium">{userFullLabel}</span>
                  {row.userId && (
                    <span className="mt-1 block text-xs text-cp-muted">User ID: {row.userId}</span>
                  )}
                </>
              )}
            </p>
            {!isSelf && row.ownerAssignedReviewerAt && (
              <p className="mt-2 text-sm text-cp-muted">
                Assigned you as reviewer on {formatReviewerAssignedDate(row.ownerAssignedReviewerAt)}
              </p>
            )}
            <p className="mt-3 font-medium text-cp-text">Full text</p>
            <p className="mt-1 whitespace-pre-wrap">{row.question}</p>

            {row.runType === "research" && row.keyFindings && row.keyFindings.length > 0 ? (
              <div className="mt-4 rounded-r-lg border-l-4 border-emerald-500 bg-emerald-50/80 pl-3 pr-3 py-3">
                <p className="text-sm font-semibold text-emerald-900">{queueKeyFindingsHeading(row)}</p>
                <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-emerald-950/90">
                  {row.keyFindings.map((f, i) => (
                    <li key={i}>{f}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {row.runType === "research" && queueResearchDisagreementLines(row.disagreementPoints, row).length > 0 ? (
              <div className="mt-4 rounded-r-lg border-l-4 border-amber-600 bg-amber-50/90 pl-3 pr-3 py-3">
                <p className="text-sm font-semibold text-amber-950">Where synthesis flags disagreements</p>
                <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-amber-950/90">
                  {queueResearchDisagreementLines(row.disagreementPoints, row).map((d, i) => (
                    <li key={i}>{d}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {row.runType === "verification" && row.verificationVerdict ? (
              <div className="mt-4 rounded-lg border border-cp-border bg-cp-surface px-3 py-2.5">
                <p className="text-sm text-cp-text">
                  <span className="font-semibold text-cp-text">Claim verdict: </span>
                  <span className={`font-semibold ${queueClaimVerdictToneClass(row.verificationVerdict)}`}>
                    {formatQueueClaimVerdictLabel(row.verificationVerdict)}
                  </span>
                </p>
                {row.claimVerdictSummary ? (
                  <p className="mt-1.5 text-sm leading-snug text-cp-muted">{row.claimVerdictSummary}</p>
                ) : null}
              </div>
            ) : null}

            {row.runType === "video" && row.verificationVerdict ? (
              <div className="mt-4 rounded-lg border border-cp-border bg-cp-surface px-3 py-2.5">
                <p className="text-sm text-cp-text flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-cp-text">Video verdict: </span>
                  <span
                    className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold ${queueVideoVerdictBadgeClass(row.verificationVerdict)}`}
                  >
                    {formatQueueVideoVerdictLabel(row.verificationVerdict)}
                  </span>
                </p>
                {row.claimVerdictSummary ? (
                  <p className="mt-1.5 text-sm leading-snug text-cp-muted">{row.claimVerdictSummary}</p>
                ) : null}
              </div>
            ) : null}

            {row.modelVerdicts && row.modelVerdicts.length > 0 ? (
              <div className="mt-4 overflow-hidden rounded-lg border border-cp-border bg-cp-surface">
                <p className="border-b border-cp-border bg-cp-raised px-3 py-2 text-sm font-semibold text-cp-text">
                  Model verdicts
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[280px] text-left text-sm">
                    <thead>
                      <tr className="border-b border-cp-border text-xs font-semibold uppercase tracking-wide text-cp-muted">
                        <th className="px-3 py-2">Model</th>
                        <th className="px-3 py-2">Verdict</th>
                        <th className="px-3 py-2">Confidence</th>
                      </tr>
                    </thead>
                    <tbody>
                      {row.modelVerdicts.map((m, i) => (
                        <tr key={`${m.modelId}-${i}`} className="border-b border-cp-border last:border-0">
                          <td className="px-3 py-2 font-medium text-cp-text align-top">
                            {m.label ?? runModelFamilyName(m.modelId)}
                          </td>
                          <td className="px-3 py-2 align-top">
                            <span
                              className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${queueModelVerdictBadgeClass(m.verdict)}`}
                            >
                              {row.runType === "video"
                                ? formatQueueVideoVerdictLabel(m.verdict)
                                : m.verdict}
                            </span>
                          </td>
                          <td className={`px-3 py-2 align-top ${queueModelVerdictToneClass(m.verdict)}`}>
                            {m.confidence ? (
                              <span className="text-cp-muted">{m.confidence}</span>
                            ) : (
                              <span className="text-cp-faint">—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {row.modelVerdicts.some((m) => m.summary) ? (
                  <ul className="space-y-2 border-t border-cp-border bg-cp-raised px-3 py-2 text-xs text-cp-muted">
                    {row.modelVerdicts.map(
                      (m, i) =>
                        m.summary && (
                          <li key={`sum-${m.modelId}-${i}`}>
                            <span className="font-semibold text-cp-text">{m.label ?? runModelFamilyName(m.modelId)}: </span>
                            {m.summary}
                          </li>
                        )
                    )}
                  </ul>
                ) : null}
              </div>
            ) : null}

            {row.runType === "verification" || row.runType === "video"
              ? (() => {
                  const view = queueVerificationAgreementView(row);
                  return (
                    <>
                      {view.note ? (
                        <p className="mt-4 rounded-lg border border-cp-border bg-cp-raised px-3 py-2 text-sm text-cp-muted" data-testid="queue-verification-independence-note">
                          {view.note}
                        </p>
                      ) : null}
                      {view.singleModelAssessment ? (
                        <p className="mt-2 text-sm text-cp-text" data-testid="queue-single-model-assessment">
                          {view.singleModelAssessment}
                        </p>
                      ) : null}
                      {view.agreeLines.length > 0 ? (
                        <div className="mt-4 rounded-r-lg border-l-4 border-emerald-500 bg-emerald-50/70 pl-3 pr-3 py-3">
                          <p className="text-sm font-semibold text-emerald-900">Where models agree</p>
                          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-emerald-950/90">
                            {view.agreeLines.map((line, i) => (
                              <li key={i}>{line}</li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                      {view.disagreeLines.length > 0 ? (
                        <div className="mt-4 rounded-r-lg border-l-4 border-red-500 bg-red-50/60 pl-3 pr-3 py-3">
                          <p className="text-sm font-semibold text-red-900">Where models disagree</p>
                          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-red-950/90">
                            {view.disagreeLines.map((line, i) => (
                              <li key={i}>{line}</li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                      {view.qualified.length > 0 ? (
                        <div className="mt-4" data-testid="queue-verification-qualified-signals">
                          <p className="text-sm font-semibold text-cp-text">{QUALIFIED_DISAGREEMENTS_HEADING}</p>
                          <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm text-cp-muted">
                            {view.qualified.map((d, i) => (
                              <li key={i}>
                                {d.text} <span className="text-xs text-cp-faint">({QUALIFIED_DISAGREEMENT_TEXT[d.basis]})</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                    </>
                  );
                })()
              : null}

            {row.runType === "verification" && row.correctParts && row.correctParts.length > 0 ? (
              <div className="mt-4">
                <p className="text-sm font-semibold text-emerald-800">What&apos;s correct</p>
                <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm text-emerald-900/90">
                  {row.correctParts.map((c, i) => (
                    <li key={i}>{c}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {row.runType === "verification" && row.incorrectParts && row.incorrectParts.length > 0 ? (
              <div className="mt-4">
                <p className="text-sm font-semibold text-red-800">What&apos;s incorrect or imprecise</p>
                <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm text-red-900/90">
                  {row.incorrectParts.map((c, i) => (
                    <li key={i}>{c}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {row.runType === "research" && queueResearchDisagreementLines(row.disagreements, row).length > 0 ? (
              <div className="mt-4">
                <p className="text-sm font-semibold text-slate-900">Key disagreements</p>
                <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm text-slate-700">
                  {queueResearchDisagreementLines(row.disagreements, row).map((d, i) => (
                    <li key={i}>{d}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {row.runType === "research" && row.qualifiedDisagreements && row.qualifiedDisagreements.length > 0 ? (
              <div className="mt-4" data-testid="queue-qualified-disagreements">
                <p className="text-sm font-semibold text-cp-text">{QUALIFIED_DISAGREEMENTS_HEADING}</p>
                <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm text-cp-muted">
                  {row.qualifiedDisagreements.map((d, i) => (
                    <li key={i}>
                      {d.text} <span className="text-xs text-cp-faint">({QUALIFIED_DISAGREEMENT_TEXT[d.basis]})</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <p className="mt-3 font-medium text-cp-text">Governance reasons</p>
            {row.collection === "runs" && row.governanceReasonsBinding && legacyPolicyReasonsNote(row.governanceReasonsBinding) ? (
              <p className="mt-1 text-xs text-cp-muted" data-testid="queue-stale-reasons">{legacyPolicyReasonsNote(row.governanceReasonsBinding)}</p>
            ) : null}
            <ul className="mt-1 list-disc pl-5">
              {(row.governanceReasons ?? []).map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
            {(row.governanceReviewedAt || row.governanceReviewComment) && (
              <div className="mt-3 text-xs text-cp-muted">
                {row.governanceReviewedAt && (
                  <p>
                    Reviewed at: {row.governanceReviewedAt}
                    {row.reviewBinding === "unbound" ? " (review not bound to a specific report version)" : ""}
                  </p>
                )}
                {row.governanceReviewComment && <p>Comment: {row.governanceReviewComment}</p>}
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
