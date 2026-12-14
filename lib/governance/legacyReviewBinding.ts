/**
 * Binds a human governance decision on a research run to the exact report content it was made on.
 *
 * Rules:
 * - A human decision (approve / block / changes requested, or an administrative override) records the content it was
 *   made on as an `rrc-v1` content digest (the Report Review canonicalisation), computed over the run with the review
 *   state itself excluded so that recording a decision does not change the digest it records.
 * - Automated policy evaluation never replaces a human decision, and never replaces the "new review required" state that
 *   follows superseded content.
 * - Report content written after a human decision does not inherit that decision: the decision is moved to
 *   `governanceReviewSuperseded` (history kept as recorded) and the run returns to review.
 * - A decision recorded before this binding existed has no digest. It is reported as "unbound" — never as current — and
 *   no digest is invented for it.
 *
 * Pure: no I/O.
 */
import { computeReportReviewContentFingerprint } from "@/lib/governance/reportReviewContent";
import type { GovernanceVersionState } from "@/lib/governance/approvalPresentation";

/** Review-state fields. Never part of the bound content. */
export const LEGACY_REVIEW_STATE_FIELDS = [
  "governanceReviewedBy",
  "governanceReviewedAt",
  "governanceReviewComment",
  "governanceReviewedContent",
  "governanceReviewSuperseded",
] as const;

export const LEGACY_REVIEWED_CONTENT_PROFILE = "rrc-v1/legacy-review" as const;
/**
 * the computation bound for a legacy decision digest. Report Review's 900,000-byte limit exists because it STORES the
 * canonical content as a snapshot in one Firestore document; a legacy decision stores only the 64-hex digest, so that
 * storage limit does not apply here. A stored run is itself at most 1 MiB (Firestore's document limit), so its canonical
 * form stays far below this bound; anything larger, and any value the canonical form cannot represent exactly
 * (unsupported_value), still fails closed: no digest, and no decision can be recorded (there is no override).
 */
export const LEGACY_REVIEWED_CONTENT_MAX_BYTES = 8 * 1024 * 1024;

export interface LegacyReviewedContent {
  profile: typeof LEGACY_REVIEWED_CONTENT_PROFILE;
  algorithm: "sha256";
  digest: string;
}

export type LegacyReviewBinding =
  /** No human decision is recorded. */
  | "none"
  /** A human decision exists but carries no content digest (recorded before binding existed, or not computable). */
  | "unbound"
  /** The human decision was made on exactly the current content. */
  | "current"
  /** The content differs from what the decision was made on, or the decision was superseded: new review required. */
  | "content_changed";

type RunData = Record<string, unknown> | null | undefined;

function nonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

/** True when the run carries a human (or administrative) governance decision. */
export function hasLegacyHumanDecision(run: RunData): boolean {
  if (!run) return false;
  return nonEmptyString(run.governanceReviewedBy) || nonEmptyString(run.governanceReviewedAt);
}

/** True when an earlier decision was superseded by new content and no new decision has been recorded since. */
export function isLegacyReviewSupersededPending(run: RunData): boolean {
  if (!run) return false;
  const s = run.governanceReviewSuperseded;
  return typeof s === "object" && s !== null && (s as Record<string, unknown>).pending === true;
}

/** The digest of the run's content as a human decision would bind it now; null when it cannot be computed. */
export function legacyReviewedContent(run: RunData): LegacyReviewedContent | null {
  if (!run || typeof run !== "object") return null;
  const content: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(run)) {
    if ((LEGACY_REVIEW_STATE_FIELDS as readonly string[]).includes(k)) continue;
    content[k] = v;
  }
  const r = computeReportReviewContentFingerprint(content, { maxBytes: LEGACY_REVIEWED_CONTENT_MAX_BYTES });
  if (!r.ok) return null;
  return { profile: LEGACY_REVIEWED_CONTENT_PROFILE, algorithm: "sha256", digest: r.fingerprint.digest };
}

export function isLegacyReviewedContent(v: unknown): v is LegacyReviewedContent {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return o.profile === LEGACY_REVIEWED_CONTENT_PROFILE && o.algorithm === "sha256" && typeof o.digest === "string" && /^[0-9a-f]{64}$/.test(o.digest);
}

/**
 * True when the current human decision on the run asks for changes (status `needs_review` with a recorded decision, the
 * shape a "changes requested" review or an administrative return-to-review leaves) and has not already been superseded.
 * Only then may the run's owner submit a revised version; approvals and blocks are never replaced by a revision.
 */
export function isLegacyRevisionRequested(run: RunData): boolean {
  if (!run) return false;
  return hasLegacyHumanDecision(run) && run.governanceStatus === "needs_review" && !isLegacyReviewSupersededPending(run);
}

/**
 * Verifies, server-side, that the content a reviewer was shown is still the run's current content. `claimed` is the
 * client-supplied reference (untrusted): it is only ever COMPARED with the digest the server computes from the run it has
 * just read, never stored or trusted on its own.
 */
export type ReviewedContentCheck = { ok: true; content: LegacyReviewedContent } | { ok: false; reason: "missing" | "malformed" | "unverifiable" | "content_changed" };
export function checkReviewedContentClaim(run: RunData, claimed: unknown): ReviewedContentCheck {
  if (claimed === undefined || claimed === null) return { ok: false, reason: "missing" };
  if (!isLegacyReviewedContent(claimed)) return { ok: false, reason: "malformed" };
  const now = legacyReviewedContent(run);
  if (!now) return { ok: false, reason: "unverifiable" };
  if (now.digest !== claimed.digest) return { ok: false, reason: "content_changed" };
  return { ok: true, content: now };
}

/**
 * A legacy human decision may be recorded only on a settled legacy report: the run finished executing
 * (`status === "complete"`), its legacy synthesis is stored, and it is not a Milestone-2 adaptive run (`adaptiveOutput` /
 * `governanceRecord`). Milestone-2 runs have their own review model, and their execution keeps writing displayed
 * content after `status` becomes "complete" (adaptive output, and a display record in a subcollection the legacy binding
 * does not cover). Legacy-active adaptive schemas (`legacyAdaptiveOutput` only) are legacy runs: their envelope is written
 * in the run request, before the client can request the legacy synthesis this rule requires. Checked inside the decision
 * transaction.
 */
export type LegacyDecisionEligibility = { ok: true } | { ok: false; reason: "run_not_complete" | "no_stored_report" | "adaptive_run" };
export function legacyDecisionEligibility(run: RunData): LegacyDecisionEligibility {
  if (!run) return { ok: false, reason: "run_not_complete" };
  if (run.adaptiveOutput !== undefined || run.governanceRecord !== undefined) {
    return { ok: false, reason: "adaptive_run" };
  }
  if (run.status !== "complete") return { ok: false, reason: "run_not_complete" };
  if (!run.synthesizedStructuredReport) return { ok: false, reason: "no_stored_report" };
  return { ok: true };
}

/** How the recorded human decision relates to the run's current content. */
export function legacyReviewBinding(run: RunData): LegacyReviewBinding {
  if (!run) return "none";
  const decided = hasLegacyHumanDecision(run);
  if (!decided) return isLegacyReviewSupersededPending(run) ? "content_changed" : "none";
  const stored = run.governanceReviewedContent;
  if (!isLegacyReviewedContent(stored)) {
    // a historical human decision (recorded before binding existed) carries no digest. A report synthesised
    // after the decision PROVES the decision was made on earlier content; nothing else establishes a binding, and no
    // digest is ever constructed for it from the current content.
    const reviewedAtMs = toMillis(run.governanceReviewedAt);
    const synthesizedAtMs = toMillis(run.synthesizedAt);
    if (reviewedAtMs !== null && synthesizedAtMs !== null && synthesizedAtMs > reviewedAtMs) return "content_changed";
    return "unbound";
  }
  const now = legacyReviewedContent(run);
  if (!now) return "unbound";
  return now.digest === stored.digest ? "current" : "content_changed";
}

/** Why a decision was superseded: a regeneration, or a revision the owner submitted after changes were requested. */
export type LegacyReviewSupersessionReason = "content_regenerated" | "revision_submitted" | "content_extended";

/**
 * The fields to write, in the same transaction as new report content, when that content replaces content a human
 * decision was made on. The decision is preserved verbatim as history; the run returns to review. `deleteField` is the
 * Firestore field-deletion sentinel (passed in to keep this module free of SDK imports).
 */
export function supersedeLegacyReviewPatch(
  run: Record<string, unknown>,
  nowIso: string,
  reason: LegacyReviewSupersessionReason,
  deleteField: unknown,
  opts: { forced: boolean } = { forced: false }
): Record<string, unknown> {
  // A human block is never lowered by any content write, forced or not (forced regeneration is owner-only, so lowering
  // would let an owner lift a block on their own run). Only a new human decision by someone else changes it.
  const keepBlocked = run.governanceStatus === "blocked";
  return {
    governanceStatus: keepBlocked ? "blocked" : "needs_review",
    governanceReviewSuperseded: {
      pending: true,
      supersededAt: nowIso,
      reason,
      priorStatus: typeof run.governanceStatus === "string" ? run.governanceStatus : null,
      priorReviewedBy: nonEmptyString(run.governanceReviewedBy) ? run.governanceReviewedBy : null,
      priorReviewedAt: nonEmptyString(run.governanceReviewedAt) ? run.governanceReviewedAt : null,
      priorReviewComment: typeof run.governanceReviewComment === "string" ? run.governanceReviewComment : null,
      priorReviewedContent: isLegacyReviewedContent(run.governanceReviewedContent) ? run.governanceReviewedContent : null,
    },
    governanceReviewedBy: deleteField,
    governanceReviewedAt: deleteField,
    governanceReviewComment: deleteField,
    governanceReviewedContent: deleteField,
  };
}

/** The append-only event recorded with a supersession. Carries no comment text (only the prior reviewer's uid and time). */
export function supersedeLegacyReviewEvent(
  run: Record<string, unknown>,
  nowIso: string,
  opts: { forced: boolean; reason?: LegacyReviewSupersessionReason } = { forced: false }
): Record<string, unknown> {
  const keepBlocked = run.governanceStatus === "blocked";
  return {
    action: "review_superseded",
    byUid: "system",
    at: nowIso,
    reason: opts.reason ?? "content_regenerated",
    forced: opts.forced,
    priorStatus: typeof run.governanceStatus === "string" ? run.governanceStatus : null,
    // Who decided and when (no comment): kept on the append-only event so a later supersession cannot erase it.
    priorReviewedBy: nonEmptyString(run.governanceReviewedBy) ? run.governanceReviewedBy : null,
    priorReviewedAt: nonEmptyString(run.governanceReviewedAt) ? run.governanceReviewedAt : null,
    nextStatus: keepBlocked ? "blocked" : "needs_review",
  };
}

/** The fields a new human decision writes alongside its status: the content binding, and closure of a pending supersession. */
export function bindLegacyReviewFields(run: Record<string, unknown>): Record<string, unknown> {
  const content = legacyReviewedContent(run);
  const out: Record<string, unknown> = { governanceReviewedContent: content ?? null };
  if (isLegacyReviewSupersededPending(run)) out.governanceReviewSuperseded = { pending: false };
  // A human decision is now the current state; a pending automated supersession is closed (merged: its history stays).
  if (isLegacyAutomatedSupersededPending(run)) out.governanceMeta = { automatedSuperseded: { pending: false, resolvedBy: "human_decision" } };
  return out;
}

/**
 * Who made the run's current legacy governance decision, and how it relates to the current content. Read by every
 * surface that labels a legacy status (governance detail, exports, queue), so an automated policy result is never
 * labelled as a human decision and a human decision is never presented as covering content it was not made on.
 *  - `human`: a reviewer's (or administrator's) decision is recorded; `versionBinding` says whether it covers this version.
 *  - `human_earlier_version`: no current human decision, but the status is a reviewer's block carried over from an
 *    earlier version (a block is never lowered by new content).
 *  - `policy`: the status is an automated policy result.
 *  - `none`: no decision (awaiting review, or never evaluated).
 */
export type LegacyDecidedBy = "human" | "human_earlier_version" | "policy" | "none";
export type LegacyDecisionVersionBinding = "current" | "not_bound" | "not_current";
export interface LegacyDecisionProvenance {
  decidedBy: LegacyDecidedBy;
  /** Only for `human`; null otherwise. */
  versionBinding: LegacyDecisionVersionBinding | null;
}
export function legacyDecisionProvenance(run: RunData): LegacyDecisionProvenance {
  if (!run) return { decidedBy: "none", versionBinding: null };
  if (hasLegacyHumanDecision(run)) {
    const b = legacyReviewBinding(run);
    return { decidedBy: "human", versionBinding: b === "current" ? "current" : b === "content_changed" ? "not_current" : "not_bound" };
  }
  const status = run.governanceStatus;
  if (isLegacyReviewSupersededPending(run)) return { decidedBy: status === "blocked" ? "human_earlier_version" : "none", versionBinding: null };
  if (status === "approved" || status === "blocked") {
    // an automated status describes only the revision its evaluation read. `not_current` when it was superseded by new
    // content (still pending a new evaluation) or its recorded evaluated digest differs from the content now (historical
    // data written before the supersession existed); null when current or not recorded.
    // VERIFIED (digest recorded and equal) -> null; SUPERSEDED -> not_current; UNVERIFIED (cannot be established) ->
    // not_bound. Only VERIFIED is ever worded as an approval of this report version.
    const b = legacyPolicyReasonsBinding(run);
    return { decidedBy: "policy", versionBinding: b === "current" ? null : b === "earlier_version" ? "not_current" : "not_bound" };
  }
  return { decidedBy: "none", versionBinding: null };
}

/**
 * the single authoritative answer to "does the run's current approval/block cover the report shown now?",
 * read by every projection that sends a research-run governance status to a client (lists, detail, queue, admin, exports).
 *  - `verified`: a recorded content digest equals the current content (human or automated).
 *  - `superseded`: reliable evidence (digest mismatch, a recorded supersession, or a synthesis after the decision) shows the
 *    decision was made on earlier content.
 *  - `unverified`: nothing establishes which version the decision was made on.
 *  - null: there is no approval or block to qualify (awaiting review, or never evaluated).
 * Clients must treat a missing value as `unverified` — never as a current approval.
 */
export type { GovernanceVersionState };
export function legacyDecisionVersionState(run: RunData): GovernanceVersionState | null {
  if (!run) return null;
  const status = run.governanceStatus;
  if (status !== "approved" && status !== "blocked") return null;
  const p = legacyDecisionProvenance(run);
  if (p.decidedBy === "human_earlier_version") return "superseded";
  if (p.decidedBy === "human") return p.versionBinding === "current" ? "verified" : p.versionBinding === "not_current" ? "superseded" : "unverified";
  if (p.decidedBy === "policy") return p.versionBinding === null ? "verified" : p.versionBinding === "not_current" ? "superseded" : "unverified";
  return "unverified";
}

/** true when an automated status stopped describing the content and no evaluation of the new content has applied. */
export function isLegacyAutomatedSupersededPending(run: RunData): boolean {
  if (!run) return false;
  const meta = run.governanceMeta;
  const s = typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>).automatedSuperseded : undefined;
  return typeof s === "object" && s !== null && (s as Record<string, unknown>).pending === true;
}

/**
 * new content never inherits an automated status. Called in the SAME transaction as every content write (so no read
 * can see new content with the old automated status). Returns the patch and the event to write, or null when nothing
 * changes: a human decision or a pending human supersession owns the status (handled by supersedeLegacyReviewPatch);
 * there is no automated status; it is already superseded; or the content after the write is exactly the revision the
 * status was evaluated on. `after` is the run as it will be after the write, or null when the write changes content the
 * digest cannot see (treated as changed — the safe direction).
 *  - approved → needs_review: an approval of an earlier revision is never current;
 *  - blocked → stays blocked: an enforcement hold until this revision is evaluated (origin recorded);
 *  - needs_review → unchanged.
 * The earlier evaluation stays recorded (governanceReasons / governanceMeta, bound to the revision it read).
 */
export function supersedeAutomatedStatusForNewContent(
  current: Record<string, unknown>,
  after: Record<string, unknown> | null,
  nowIso: string,
  reason: LegacyReviewSupersessionReason
): { patch: Record<string, unknown>; event: Record<string, unknown> } | null {
  if (hasLegacyHumanDecision(current) || isLegacyReviewSupersededPending(current) || isLegacyAutomatedSupersededPending(current)) return null;
  const status = current.governanceStatus;
  if (status !== "approved" && status !== "blocked" && status !== "needs_review") return null;
  const meta = current.governanceMeta;
  const evaluated = typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>).evaluatedContent : undefined;
  const evaluationId = typeof meta === "object" && meta !== null && typeof (meta as Record<string, unknown>).evaluationId === "string" ? ((meta as Record<string, unknown>).evaluationId as string) : null;
  const afterDigest = after ? legacyReviewedContent(after) : null;
  if (afterDigest && isLegacyReviewedContent(evaluated) && evaluated.digest === afterDigest.digest) return null;
  const beforeDigest = after ? legacyReviewedContent(current) : null;
  if (afterDigest && beforeDigest && afterDigest.digest === beforeDigest.digest) return null; // an identical rewrite
  const nextStatus = status === "blocked" ? "blocked" : "needs_review";
  const record = {
    pending: true,
    supersededAt: nowIso,
    reason,
    priorStatus: status,
    priorEvaluationId: evaluationId,
    priorEvaluatedContent: isLegacyReviewedContent(evaluated) ? evaluated : null,
    // the record is MERGED into governanceMeta, so a re-opened supersession must clear the keys an
    // earlier closure wrote (evaluation or human decision); otherwise the open record would still read as resolved.
    resolvedAt: null,
    resolvedBy: null,
    resolvedByEvaluationId: null,
  };
  return {
    // Stored inside governanceMeta (governance state, excluded from every content fingerprint — rrc-v1's exclusion list
    // already names it), so recording it never changes a report-review digest. Merged, so the earlier meta is kept.
    patch: { governanceStatus: nextStatus, governanceMeta: { automatedSuperseded: record } },
    event: { action: "automated_status_superseded", byUid: "system", at: nowIso, reason, priorStatus: status, nextStatus, priorEvaluationId: evaluationId, priorEvaluatedContent: record.priorEvaluatedContent },
  };
}

/**
 * Which report version the stored policy reasons were evaluated against. An evaluation records the digest of the
 * exact content it evaluated (`governanceMeta.evaluatedContent`); it is compared with the current content, never
 * recomputed or re-evaluated. Without that record the version is `unknown` — except that reasons on a run whose decision
 * was ever superseded always predate the supersession (evaluation never applies after one), so they are `earlier_version`.
 */
export type LegacyPolicyReasonsBinding = "current" | "earlier_version" | "unknown";
export function legacyPolicyReasonsBinding(run: RunData): LegacyPolicyReasonsBinding {
  if (!run) return "unknown";
  const meta = run.governanceMeta;
  const m = typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>) : {};
  // new content superseded the automated result and no evaluation of the new content has applied since.
  if (isLegacyAutomatedSupersededPending(run)) return "earlier_version";
  const evaluated = m.evaluatedContent;
  if (isLegacyReviewedContent(evaluated)) {
    const now = legacyReviewedContent(run);
    if (!now) return "unknown";
    return now.digest === evaluated.digest ? "current" : "earlier_version";
  }
  // only a matching recorded digest establishes "current". An evaluation applied by the
  // update-time revision check (content that cannot be fingerprinted) and the absence of a recorded supersession do not:
  // such a decision falls through to the timestamp check (which can only prove supersession) and otherwise "unknown".
  const s = run.governanceReviewSuperseded;
  if (typeof s === "object" && s !== null) return "earlier_version";
  // historical rows (Production never recorded a digest): timestamps may PROVE supersession (a synthesis after
  // the evaluation), never a binding. Anything else is unknown.
  const evaluatedAtMs = toMillis(m.evaluatedAt);
  const synthesizedAtMs = toMillis(run.synthesizedAt);
  if (evaluatedAtMs !== null && synthesizedAtMs !== null && synthesizedAtMs > evaluatedAtMs) return "earlier_version";
  return "unknown";
}

/** Milliseconds of an ISO string, Date or Firestore Timestamp (or its plain {seconds, nanoseconds} form); null otherwise. */
export function strictTimestampMillis(v: unknown): number | null {
  return toMillis(v);
}
function toMillis(v: unknown): number | null {
  if (typeof v === "string") {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?Z$/.exec(v);
    if (!m) return null;
    const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number);
    // calendar-invalid values (2026-02-31, 24:00:00, :60) are not timestamps; Date.parse would roll them over.
    if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || se > 59) return null;
    const ms = Date.UTC(y, mo - 1, d, h, mi, se) + (m[7] ? Math.floor(Number(m[7]) * 1000) : 0);
    const back = new Date(Date.UTC(y, mo - 1, d));
    if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
    return Number.isFinite(ms) ? ms : null;
  }
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  if (typeof v === "object" && v !== null) {
    const o = v as { toMillis?: unknown; seconds?: unknown; nanoseconds?: unknown };
    if (typeof o.toMillis === "function") {
      const ms = (o.toMillis as () => number)();
      return Number.isFinite(ms) ? ms : null;
    }
    if (typeof o.seconds === "number" && Number.isFinite(o.seconds)) return o.seconds * 1000 + (typeof o.nanoseconds === "number" ? o.nanoseconds / 1e6 : 0);
  }
  return null;
}

/** The decision a pending supersession replaced (history as recorded), or null. Carries the prior reviewer's uid only. */
export interface PreviousLegacyDecision {
  status: "approved" | "needs_review" | "blocked" | null;
  reviewedByUid: string | null;
  reviewedAt: string | null;
  supersededAt: string | null;
  reason: LegacyReviewSupersessionReason | null;
}
export function previousLegacyDecision(run: RunData): PreviousLegacyDecision | null {
  if (!run || !isLegacyReviewSupersededPending(run)) return null;
  const s = run.governanceReviewSuperseded as Record<string, unknown>;
  const st = s.priorStatus;
  const reason = s.reason;
  return {
    status: st === "approved" || st === "needs_review" || st === "blocked" ? st : null,
    reviewedByUid: nonEmptyString(s.priorReviewedBy) ? s.priorReviewedBy : null,
    reviewedAt: nonEmptyString(s.priorReviewedAt) ? s.priorReviewedAt : null,
    supersededAt: nonEmptyString(s.supersededAt) ? s.supersededAt : null,
    reason: reason === "content_regenerated" || reason === "revision_submitted" || reason === "content_extended" ? reason : null,
  };
}

/**
 * the version state for any governed collection. Claims (`verifications`) and videos (`videoVerifications`) are
 * single-version records: their content is written once, at creation (pinned by governanceVersionStateWriters.spec.ts),
 * so a decision on one always covers the only version there is. Research runs use the content binding above.
 */
export function governanceVersionStateFor(collection: "runs" | "verifications" | "videoVerifications", doc: RunData): GovernanceVersionState | null {
  if (collection === "runs") return legacyDecisionVersionState(doc);
  if (!doc) return null;
  const status = doc.governanceStatus;
  return status === "approved" || status === "blocked" ? "verified" : null;
}

