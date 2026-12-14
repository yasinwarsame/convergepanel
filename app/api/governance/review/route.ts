/**
 * Record a governance review decision on a run or verification document.
 */

import { NextRequest, NextResponse } from "next/server";
import type { DocumentData } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase/admin";
import { isWorkspaceBoundVerificationArtifact } from "@/lib/verification/verificationArtifactScope";
import { sanitizeForFirestore } from "@/lib/firestore/sanitizeForFirestore";
import {
  governanceQueuePlanForbiddenResponse,
  resolveGovernanceVisibleUserIds,
  runOwnerVisibleInGovernance,
} from "@/lib/governance/governanceVisibleUserIds";
import { writeAuditEvent } from "@/lib/governance/auditLog";
import { writeGuardedGovernanceAuditRow } from "@/lib/governance/governanceAuditRow";
import { isResearchDeletedInTx, isResearchWriteRefusedError, runResearchWrite } from "@/lib/firestore/researchDeletionBarrier";
import { resolveGovernanceRequestUser } from "@/lib/governance/authCheck";
import { governanceAuthDenialResponse } from "@/lib/governance/governanceAuthDenial";
import { validateRunWorkspaceAssociation } from "@/lib/workspaces/runWorkspaceIntegrity";
import { logger } from "@/lib/logger";
import { bindLegacyReviewFields, checkReviewedContentClaim, isLegacyReviewedContent, legacyDecisionEligibility } from "@/lib/governance/legacyReviewBinding";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ReviewAction = "approved" | "blocked" | "changes_requested";

export async function POST(request: NextRequest) {
  if (!adminDb) {
    return NextResponse.json(
      { ok: false, error: { code: "internal_error", message: "Database unavailable" } },
      { status: 500 }
    );
  }

  const resolved = await resolveGovernanceRequestUser(request, { route: "POST /api/governance/review" });
  if (!resolved.ok) return governanceAuthDenialResponse(resolved.status);

  const vis = await resolveGovernanceVisibleUserIds(resolved.uid);
  if (!vis.ok) {
    if (vis.kind === "plan_required") {
      return governanceQueuePlanForbiddenResponse();
    }
    return NextResponse.json(
      { ok: false, error: { code: "internal_error", message: "Database unavailable" } },
      { status: 500 }
    );
  }

  let body: {
    runId?: string;
    collection?: "runs" | "verifications" | "videoVerifications";
    action?: ReviewAction;
    comment?: string;
    /** Research runs: the content reference the reviewer was shown (from the queue). Untrusted; only compared. */
    reviewedContent?: unknown;
  };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      {
        ok: false,
        error: { code: "validation_error", message: "Invalid JSON body", fields: { body: "Invalid JSON" } },
      },
      { status: 400 }
    );
  }

  const { runId, collection: coll, action, comment } = body;
  const fields: Record<string, string> = {};

  if (!runId || typeof runId !== "string" || !runId.trim()) {
    fields.runId = "Required non-empty string";
  } else if (runId.includes("/")) {
    // A document id is one path segment. A "/" would address a nested document (review round 2, m-2).
    fields.runId = "Must be a single document id";
  }
  if (coll !== "runs" && coll !== "verifications" && coll !== "videoVerifications") {
    fields.collection = 'Must be "runs", "verifications", or "videoVerifications"';
  }
  if (action !== "approved" && action !== "blocked" && action !== "changes_requested") {
    fields.action = "Invalid action";
  }
  // A research-run decision must name the exact content the reviewer was shown. The server re-computes the content
  // digest from the run inside the decision transaction and refuses the decision unless they match.
  if (coll === "runs" && !isLegacyReviewedContent(body.reviewedContent)) {
    fields.reviewedContent = "Required: the report content reference you reviewed. Refresh the review queue and try again.";
  }

  if (Object.keys(fields).length > 0) {
    return NextResponse.json(
      {
        ok: false,
        error: { code: "validation_error", message: "Validation failed", fields },
      },
      { status: 400 }
    );
  }

  const collection = coll as "runs" | "verifications" | "videoVerifications";
  const reviewAction = action as ReviewAction;
  const docId = (runId as string).trim();

  if (
    (reviewAction === "blocked" || reviewAction === "changes_requested") &&
    (!comment || typeof comment !== "string" || !comment.trim())
  ) {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "validation_error",
          message: "Comment is required when blocking or requesting changes",
          fields: { comment: "Comment is required when blocking or requesting changes" },
        },
      },
      { status: 400 }
    );
  }

  const finalComment =
    reviewAction === "approved"
      ? (typeof comment === "string" && comment.trim()
          ? comment.trim()
          : "Approved via governance dashboard")
      : String(comment).trim();

  const ref = adminDb.collection(collection).doc(docId);
  const snap = await ref.get();
  if (!snap.exists) {
    return NextResponse.json(
      { ok: false, error: { code: "not_found", message: "Run not found" } },
      { status: 404 }
    );
  }

  const data = snap.data() as Record<string, unknown>;

  // TEAM-VERIFICATION-PARITY-R1 — the legacy governance review NEVER mutates
  // a Workspace-bound Claim/Video artifact. Concealed exactly like a missing
  // artifact for every caller (creator, legacy reviewer, global admin), BEFORE
  // legacy visibility, status handling, the write, the audit event and the
  // governanceEvents append.
  if (collection !== "runs" && isWorkspaceBoundVerificationArtifact(data)) {
    return NextResponse.json(
      { ok: false, error: { code: "not_found", message: "Run not found" } },
      { status: 404 }
    );
  }

  const ownerUid = String(data.userId ?? data.uid ?? "").trim();
  // No reviewer decides on their own run (an owner can never lift a block or approve their own content by any route).
  if (ownerUid && ownerUid === resolved.uid) {
    return NextResponse.json(
      { ok: false, error: { code: "forbidden", message: "You cannot review your own run." } },
      { status: 403 }
    );
  }
  if (!runOwnerVisibleInGovernance(vis.visibleUserIds, ownerUid)) {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "forbidden",
          message: "You don't have permission to review this run.",
        },
      },
      { status: 403 }
    );
  }

  // Phase 4B — Mandatory Workspace Integrity, requester-independent, before
  // this decision mutates governance state or its response discloses any
  // run content. Scoped to "runs" — Workspace-bound verifications/
  // videoVerifications were already concealed above (R1).
  if (collection === "runs") {
    const integrity = await validateRunWorkspaceAssociation(data);
    if (integrity.classification === "invalid") {
      logger.warn("[governance/review] workspace_run_integrity_failed", { runId: docId, reason: integrity.reason });
      return NextResponse.json(
        { ok: false, error: { code: "not_found", message: "Run not found" } },
        { status: 404 }
      );
    }
  }

  const prevStatus =
    typeof data.governanceStatus === "string" && data.governanceStatus ? data.governanceStatus : "needs_review";

  const nextGovernanceStatus = reviewAction === "changes_requested" ? "needs_review" : reviewAction;

  if (
    (reviewAction === "approved" || reviewAction === "blocked") &&
    prevStatus === reviewAction
  ) {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "already_reviewed",
          message: `This run is already ${reviewAction}.`,
        },
      },
      { status: 400 }
    );
  }

  // "Changes requested" keeps the status at needs_review, so it is a valid decision on a run awaiting review (including a
  // revised version). It is serialised against other decisions by the decision-identity compare-and-set below.
  const changesRequestedOnPending = reviewAction === "changes_requested" && prevStatus === "needs_review";
  if (nextGovernanceStatus === prevStatus && !changesRequestedOnPending) {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "already_reviewed",
          message:
            prevStatus === "needs_review"
              ? "This run is already awaiting review."
              : `No status change (${prevStatus}).`,
        },
      },
      { status: 400 }
    );
  }

  if (prevStatus === "blocked" && reviewAction === "approved") {
    // Phase FIRST-ADMIN-C7 — shape, not identity. This wrote the reviewer's raw
    // UID and a run id belonging to ANOTHER tenant into plaintext runtime logs
    // on every blocked-run override. The identified record of exactly this
    // event — actor uid and email, run id, run owner uid and email, both
    // statuses — is written below by `writeAuditEvent` into an access-
    // controlled collection, which is where identified data belongs. The log
    // line answers "did an override happen", and it still does.
    console.log(`[governance/review] Override: a blocked run was approved (prevStatus=${prevStatus})`);
  }

  const reviewableStatuses = new Set(["needs_review", "blocked"]);
  if (!reviewableStatuses.has(prevStatus)) {
    const message =
      prevStatus === "approved"
        ? "This run is already approved."
        : `This run cannot be reviewed in its current state (${prevStatus}).`;
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: prevStatus === "approved" ? "already_reviewed" : "invalid_status",
          message,
        },
      },
      { status: 400 }
    );
  }

  const patch = sanitizeForFirestore({
    governanceStatus: nextGovernanceStatus,
    governanceReviewedBy: resolved.uid,
    governanceReviewedAt: new Date().toISOString(),
    governanceReviewComment: finalComment,
  }) as DocumentData;

  // Roadmap 4.2a (R1) — the status transition is a compare-and-set. Every check
  // above ran against `prevStatus` from a plain read; the transaction re-reads
  // the document and commits ONLY if its status is still exactly that value.
  // Two concurrent decisions that both validated against the same status
  // therefore serialize: one commits, the other re-reads a different status and
  // is refused with 409 before any write. The audit row and the governanceEvents
  // append below run only after a committed transition, so a refused request
  // produces neither.
  //
  // Authority is re-validated in the SAME transaction (A1, closing the TOCTOU
  // between `resolveGovernanceVisibleUserIds` above and this commit). An
  // assignment-derived reviewer ("assigners" scope) must still be the reviewer
  // named on the owner's own record; a removal or reassignment that lands
  // first makes this request fail 403 with no write. A governance admin
  // (`admin_global`) holds no assignment and is not re-checked here. Every
  // other scope was refused above and never reaches this point. All reads
  // precede the single write.
  const requiresAssignment = vis.queueScope === "assigners";
  const ownerRef = adminDb.collection("users").doc(ownerUid);
  const outcome = await adminDb.runTransaction(async (txn) => {
    const current = await txn.get(ref);
    const ownerSnap = requiresAssignment ? await txn.get(ownerRef) : null;
    if (ownerSnap) {
      const assigned = (ownerSnap.data() as Record<string, unknown> | undefined)?.governanceReviewerUid;
      if (assigned !== resolved.uid) return "revoked" as const;
    }
    if (!current.exists) return "conflict" as const;
    // Research deletion integrity: a research run that is deleted or being deleted takes no decision (checked in this
    // transaction, before the write).
    if (collection === "runs" && (await isResearchDeletedInTx(txn, adminDb!, docId, current))) return "gone" as const;
    const currentData = current.data() as Record<string, unknown>;
    const currentStatus =
      typeof currentData.governanceStatus === "string" && currentData.governanceStatus
        ? currentData.governanceStatus
        : "needs_review";
    if (currentStatus !== prevStatus) return "conflict" as const;
    // The decision identity must also be unchanged (a same-status decision — changes requested on a run awaiting review —
    // does not change the status, so the status alone cannot serialise two decisions).
    const decisionId = (d: Record<string, unknown>) =>
      JSON.stringify([d.governanceReviewedAt ?? null, d.governanceReviewedBy ?? null, (d.governanceReviewSuperseded as { pending?: unknown } | undefined)?.pending ?? null]);
    if (decisionId(currentData) !== decisionId(data)) return "conflict" as const;
    if (collection === "runs") {
      // Only a settled legacy report takes a legacy decision (see legacyDecisionEligibility).
      if (!legacyDecisionEligibility(currentData).ok) return "not_reviewable" as const;
      // The decision applies only to the content the reviewer was shown: re-computed here, from the run as read in this
      // transaction, and compared with the reference the reviewer submitted. A later version is never substituted.
      const shown = checkReviewedContentClaim(currentData, body.reviewedContent);
      if (!shown.ok) return shown.reason === "content_changed" ? ("content_changed" as const) : ("content_unverifiable" as const);
      // Records the exact content the decision was made on (equal to the verified reference) and closes a pending supersession.
      txn.set(ref, { ...patch, ...bindLegacyReviewFields(currentData), governanceReviewedContent: shown.content }, { merge: true });
      return "committed" as const;
    }
    txn.set(ref, patch, { merge: true });
    return "committed" as const;
  });
  if (outcome === "not_reviewable") {
    return NextResponse.json(
      { ok: false, error: { code: "not_reviewable", message: "This report is not ready for review, or uses a different review process." } },
      { status: 409 }
    );
  }
  if (outcome === "content_changed" || outcome === "content_unverifiable") {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: outcome,
          message:
            outcome === "content_changed"
              ? "This report changed after it was shown to you. Refresh and review the current version."
              : "This report's content could not be verified. Refresh and try again.",
        },
      },
      { status: 409 }
    );
  }
  if (outcome === "gone") {
    return NextResponse.json(
      { ok: false, error: { code: "not_found", message: "Run not found" } },
      { status: 404 }
    );
  }
  if (outcome === "revoked") {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "forbidden",
          message: "You don't have permission to review this run.",
        },
      },
      { status: 403 }
    );
  }
  if (outcome !== "committed") {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "conflict",
          message: "This run was reviewed by someone else in the meantime. Refresh and try again.",
        },
      },
      { status: 409 }
    );
  }

  const runData = data;
  const rowOwnerUid = String(runData.userId ?? runData.uid ?? ownerUid ?? "").trim();
  let runOwnerEmail = typeof runData.userEmail === "string" ? runData.userEmail.trim() : "";
  if (!runOwnerEmail || !runOwnerEmail.includes("@")) {
    runOwnerEmail = "";
    if (rowOwnerUid) {
      try {
        const ownerDoc = await adminDb.collection("users").doc(rowOwnerUid).get();
        const od = ownerDoc.data() as Record<string, unknown> | undefined;
        const fromProfile = typeof od?.email === "string" ? od.email.trim() : "";
        runOwnerEmail =
          fromProfile && fromProfile.includes("@") ? fromProfile : rowOwnerUid;
      } catch {
        runOwnerEmail = rowOwnerUid;
      }
    }
  }

  const uid = resolved.uid;
  const userEmail = resolved.email;
  const consensusSummary = runData.consensusSummary as Record<string, unknown> | undefined;
  const consensusFromSummary =
    consensusSummary && typeof consensusSummary.overallConsensusScore === "number"
      ? consensusSummary.overallConsensusScore
      : null;
  const consensusScore =
    typeof runData.consensusScore === "number" ? runData.consensusScore : consensusFromSummary;

  const auditNextStatus = reviewAction === "changes_requested" ? "needs_review" : reviewAction;

  /** Single global audit row per review (governanceEvents subcollection is updated below). */
  const auditQuestion =
    collection === "videoVerifications"
      ? (() => {
          const meta = runData.metadata as Record<string, unknown> | undefined;
          const dur =
            meta && typeof meta.duration === "number" && Number.isFinite(meta.duration)
              ? `${Math.round(meta.duration)}s`
              : "unknown";
          const w = meta && typeof meta.width === "number" ? meta.width : "?";
          const h = meta && typeof meta.height === "number" ? meta.height : "?";
          const fn =
            typeof runData.fileName === "string" && runData.fileName.trim()
              ? runData.fileName.trim()
              : "Uploaded video";
          return `Video: ${fn} (${dur}, ${w}x${h})`.substring(0, 200);
        })()
      : String(runData.question ?? runData.claim ?? runData.query ?? "").substring(0, 200);

  const auditEvent = {
    runId: docId,
    collection,
    runType:
      collection === "videoVerifications" ? "video" : collection === "verifications" ? "claim" : "research",
    action: reviewAction,
    byUid: uid,
    byEmail: userEmail,
    comment: finalComment || undefined,
    prevStatus,
    nextStatus: auditNextStatus,
    runOwnerUid: rowOwnerUid,
    runOwnerEmail,
    question: auditQuestion,
    consensusScore: consensusScore ?? null,
  };
  const governanceEventDoc = sanitizeForFirestore({
      action: reviewAction,
      byUid: resolved.uid,
      byEmail: resolved.email,
      at: new Date().toISOString(),
      comment: finalComment,
      prevStatus,
      nextStatus: nextGovernanceStatus,
    }) as DocumentData;

  if (collection === "runs") {
    // Research deletion integrity: the audit row (question, comment) and the governance event (comment) are each written
    // in a transaction guarded by the deletion barrier. If the run was deleted after the decision committed, neither is
    // written. The decision itself committed before the deletion and is removed by it. The audit row stays best-effort,
    // exactly like writeAuditEvent. The event keeps its own failure behavior: an error still propagates.
    const db = adminDb;
    await writeGuardedGovernanceAuditRow(db, docId, auditEvent);
    try {
      await runResearchWrite(db, docId, (tx) => {
        tx.create(ref.collection("governanceEvents").doc(), governanceEventDoc);
      });
    } catch (err) {
      if (!isResearchWriteRefusedError(err)) throw err;
      logger.warn("[governance/review] run deleted after the decision; governance event not written", { refusal: err.refusal });
    }
  } else {
    await writeAuditEvent(auditEvent);

    await ref.collection("governanceEvents").add(governanceEventDoc);
  }

  return NextResponse.json({
    ok: true,
    runId: docId,
    action: reviewAction,
    prevStatus,
    newStatus: nextGovernanceStatus,
  });
}
