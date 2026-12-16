import "server-only";
import { FieldValue } from "firebase-admin/firestore";
import { runResearchWrite } from "@/lib/firestore/researchDeletionBarrier";
import { buildGovernanceAuditRow, GOVERNANCE_AUDIT_COLLECTION } from "@/lib/governance/governanceAuditRow";
import { hasLegacyHumanDecision, isLegacyRevisionRequested, supersedeAutomatedStatusForNewContent, supersedeLegacyReviewEvent, supersedeLegacyReviewPatch, type LegacyReviewSupersessionReason } from "@/lib/governance/legacyReviewBinding";

export type StoreSynthesisOutcome =
  /** The stored report carries a human decision and this request may not replace it: nothing was written. */
  | { kind: "held"; current: Record<string, unknown> }
  /** New content was written over content a human decision was made on; that decision was superseded in the same write. */
  | { kind: "superseded"; current: Record<string, unknown> }
  /** New content was written; no human decision was involved. */
  | { kind: "written"; current: Record<string, unknown> };

/**
 * Stores newly generated synthesis fields on `runs/{runId}` without letting new content inherit a human decision.
 *
 * In ONE transaction (with the research deletion barrier):
 * - no human decision recorded → the fields are written;
 * - a human decision and a stored report, not forced → nothing is written ("held"; the caller returns the stored report);
 * - a human decision and (no stored report, or a SYSTEM_ADMIN-forced regeneration) → the fields are written and the
 *   decision is superseded: moved verbatim to `governanceReviewSuperseded`, event appended, status back to review —
 *   a human block always stays blocked (forced or not): only a new human decision changes it.
 *
 * A run whose earlier decision was already superseded (reviewer fields cleared, a block still in force) has no current
 * decision, so any store writes content only: the status, including a block, is left for a new human review.
 *
 * `forced` must only be true for a server-verified SYSTEM_ADMIN request.
 *
 * `revision` is the owner's explicit "submit a revised version" request. It replaces stored content only while the
 * current decision asks for changes (isLegacyRevisionRequested, re-checked in this transaction): the decision is
 * superseded with reason "revision_submitted" and the new version waits for a new human decision. If an approval or a
 * block landed first, nothing is written ("held").
 */
/**
 * In a research-write transaction (`run` read in it): if the run carries a human decision, supersede it — moved verbatim to
 * history, event appended, back to review; a block stays blocked (never forced here). Returns true when it superseded.
 * Used by every writer that adds report content after a run may already have been reviewed (execution writers), so new
 * content never inherits a decision — whatever the order of writes.
 */
export function supersedeDecisionForNewContentInTx(
  tx: FirebaseFirestore.Transaction,
  runRef: FirebaseFirestore.DocumentReference,
  current: Record<string, unknown>,
  nowIso: string,
  db: FirebaseFirestore.Firestore
): boolean {
  if (!hasLegacyHumanDecision(current)) {
    // no human decision — an automated status of the earlier content stops being current in this same write. The
    // content written here is not (reliably) visible in `current`, so it is treated as changed.
    supersedeAutomatedStatusInTx(tx, db, runRef, current, null, nowIso, "content_extended");
    return false;
  }
  tx.set(runRef, supersedeLegacyReviewPatch(current, nowIso, "content_extended", FieldValue.delete(), { forced: false }), { merge: true });
  tx.create(runRef.collection("governanceEvents").doc(), supersedeLegacyReviewEvent(current, nowIso, { forced: false, reason: "content_extended" }));
  return true;
}

/**
 * Merges execution-written report content (`fields`) into `runs/{runId}` behind the deletion barrier, superseding a human
 * decision in the same transaction if one exists (see supersedeDecisionForNewContentInTx).
 */
export async function mergeRunContentRespectingReview(db: FirebaseFirestore.Firestore, runId: string, fields: Record<string, unknown>): Promise<void> {
  const runRef = db.collection("runs").doc(runId);
  await runResearchWrite(db, runId, (tx, run) => {
    const current = (run.data() ?? {}) as Record<string, unknown>;
    // Content first; the supersession (if any) is merged after it in the same transaction.
    tx.set(runRef, fields, { merge: true });
    supersedeDecisionForNewContentInTx(tx, runRef, current, new Date().toISOString(), db);
  });
}

export async function storeSynthesisRespectingReview(
  db: FirebaseFirestore.Firestore,
  runId: string,
  fields: Record<string, unknown>,
  opts: { forced: boolean; revision?: boolean; now?: () => string }
): Promise<StoreSynthesisOutcome> {
  const runRef = db.collection("runs").doc(runId);
  return runResearchWrite(db, runId, (tx, run) => {
    const current = (run.data() ?? {}) as Record<string, unknown>;
    const decided = hasLegacyHumanDecision(current);
    const revisionAccepted = opts.revision === true && isLegacyRevisionRequested(current);
    if (decided && current.synthesizedStructuredReport && !opts.forced && !revisionAccepted) return { kind: "held" as const, current };
    if (decided) {
      const nowIso = (opts.now ?? (() => new Date().toISOString()))();
      const reason = revisionAccepted && !opts.forced ? "revision_submitted" : "content_regenerated";
      tx.update(runRef, { ...fields, ...supersedeLegacyReviewPatch(current, nowIso, reason, FieldValue.delete(), { forced: opts.forced }) });
      tx.create(runRef.collection("governanceEvents").doc(), supersedeLegacyReviewEvent(current, nowIso, { forced: opts.forced, reason }));
      return { kind: "superseded" as const, current };
    }
    tx.update(runRef, fields);
    // in the same transaction, an automated status evaluated on other content stops being current.
    const topLevel = Object.keys(fields).every((k) => !k.includes("."));
    supersedeAutomatedStatusInTx(tx, db, runRef, current, topLevel ? { ...current, ...fields } : null, (opts.now ?? (() => new Date().toISOString()))(), "content_regenerated");
    return { kind: "written" as const, current };
  });
}

/** writes the automated-status supersession (patch + append-only event) in the caller's transaction, if one applies. */
export function supersedeAutomatedStatusInTx(
  tx: FirebaseFirestore.Transaction,
  db: FirebaseFirestore.Firestore,
  runRef: FirebaseFirestore.DocumentReference,
  current: Record<string, unknown>,
  after: Record<string, unknown> | null,
  nowIso: string,
  reason: LegacyReviewSupersessionReason
): boolean {
  const s = supersedeAutomatedStatusForNewContent(current, after, nowIso, reason);
  if (!s) return false;
  tx.set(runRef, s.patch, { merge: true });
  tx.create(runRef.collection("governanceEvents").doc(), s.event);
  // the organization audit log records the transition too (same transaction, behind the deletion barrier the
  // caller holds). Status transition and ids only: no question text, reasons or comments.
  tx.create(
    db.collection(GOVERNANCE_AUDIT_COLLECTION).doc(),
    buildGovernanceAuditRow({
      runId: runRef.id,
      collection: "runs",
      runType: "research",
      action: "automated_status_superseded",
      byUid: "system",
      byEmail: "system",
      prevStatus: s.event.priorStatus,
      nextStatus: s.event.nextStatus,
      reason,
      runOwnerUid: typeof current.userId === "string" ? current.userId : "",
      runOwnerEmail: typeof current.userEmail === "string" ? current.userEmail : "",
    }, () => nowIso)
  );
  return true;
}
