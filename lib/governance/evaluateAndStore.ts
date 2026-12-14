/**
 * Persist governance evaluation on run / verification documents (non-blocking for callers).
 */

import "server-only";
import type { DocumentData } from "firebase-admin/firestore";
import { getEffectiveEntitlements } from "@/lib/admin/entitlements";
import { adminDb } from "@/lib/firebase/admin";
import { sanitizeForFirestore } from "@/lib/firestore/sanitizeForFirestore";
import { loadGovernancePolicy } from "@/lib/governance/governancePolicyStore";
import { writeAuditEvent } from "@/lib/governance/auditLog";
import { writeGuardedGovernanceAuditRow } from "@/lib/governance/governanceAuditRow";
import { isResearchWriteRefusedError, runResearchWrite } from "@/lib/firestore/researchDeletionBarrier";
import { hasLegacyHumanDecision, isLegacyAutomatedSupersededPending, isLegacyReviewSupersededPending, isLegacyReviewedContent, legacyReviewedContent, type LegacyReviewedContent } from "@/lib/governance/legacyReviewBinding";
import { logger } from "@/lib/logger";
import { outcomeForNotAppliedReason, recordEvaluationCounter } from "@/lib/governance/evaluationOutcomeMetrics";
import { evaluateGovernance } from "./evaluateGovernance";
import type { GovernanceInput, GovernancePolicy } from "./evaluateGovernance";

let cachedPolicy: GovernancePolicy | null = null;
let cachedPolicyTimestamp = 0;
const POLICY_CACHE_TTL_MS = 60_000;

async function loadPolicy(): Promise<GovernancePolicy> {
  const now = Date.now();
  if (cachedPolicy && now - cachedPolicyTimestamp < POLICY_CACHE_TTL_MS) {
    return cachedPolicy;
  }
  const policy = await loadGovernancePolicy();
  cachedPolicy = policy;
  cachedPolicyTimestamp = now;
  return policy;
}

export type GovernanceEvalStatus = "approved" | "needs_review" | "blocked";

export async function evaluateAndStoreGovernance(params: {
  runId: string;
  collection: "runs" | "verifications" | "videoVerifications";
  input: GovernanceInput;
  /** When missing, evaluation is skipped (e.g. anonymous / unknown owner). */
  ownerUid?: string | null;
  /** Research runs: the digest of the exact run content `input` was derived from. Recorded with the reasons (never recomputed). */
  evaluatedContent?: LegacyReviewedContent | null;
  /** Research runs: Firestore's update time of the read `input` was derived from — the revision check when no digest exists. */
  evaluatedUpdateTime?: FirebaseFirestore.Timestamp | null;
}): Promise<{ governanceStatus: GovernanceEvalStatus } | null> {
  // research-run evaluations are counted once per call (attempted, then exactly one outcome), outside any transaction.
  let counted: "no" | "attempted" | "outcome" = "no";
  try {
    if (!adminDb) {
      console.warn("[governance] evaluateAndStoreGovernance skipped: Firestore unavailable");
      return null;
    }

    const ownerUid = params.ownerUid?.trim();
    if (!ownerUid) {
      return null;
    }

    const entitlements = await getEffectiveEntitlements(ownerUid);
    if (entitlements.planId === "free") {
      return null;
    }

    if (params.collection === "runs") {
      counted = "attempted";
      await recordEvaluationCounter(adminDb, "attempted");
    }
    const policy = await loadPolicy();
    // Privacy remediation (2026-11-17 audit, L1): previously an unconditional
    // `console.log` that wrote the first 50 characters of the user's claim /
    // question to the runtime log on every paid run. Now metadata only — the
    // question's LENGTH, never its text — via the shared logger, at info so the
    // operational signal (which run, which scores) is unchanged. (Line count kept:
    // workspaceReviewPanelMutations.spec.ts pins the `.add()` site below by line; it is at line 172.)
    logger.info("[governance/evaluateAndStore] Evaluating governance", {
      runId: params.runId,
      collection: params.collection,
      consensusScore: params.input.consensusScore,
      evidenceQuality: params.input.evidenceQuality,
      runType: params.input.runType,
      questionLength: typeof params.input.question === "string" ? params.input.question.length : 0,
    });
    const result = evaluateGovernance(params.input, policy);

    const statusDoc = sanitizeForFirestore({
          governanceStatus: result.status,
          governanceReasons: result.reasons,
          governanceMeta: result.meta,
        }) as DocumentData;
    const eventDoc = sanitizeForFirestore({
          action: "evaluated",
          byUid: "system",
          byEmail: "system",
          at: new Date().toISOString(),
          nextStatus: result.status,
          reasons: result.reasons,
          policyVersion: policy.policyVersion,
          // Step 6 D5.1 — the parent's `governanceMeta` is current state and a
          // later re-evaluation replaces it; this append-only event is what
          // keeps the score semantics that governed THIS evaluation.
          scoreFamily: result.meta.scoreFamily,
          scoreThresholdsInEffect: result.meta.scoreThresholdsInEffect,
        }) as DocumentData;
    const auditEvent = (runOwnerEmail: string) => ({
      runId: params.runId,
      collection: params.collection,
      runType: params.input.runType === "verification" ? "claim" : "research",
      action: "evaluated",
      byUid: "system",
      byEmail: "system",
      nextStatus: result.status,
      reasons: result.reasons,
      policyVersion: policy.policyVersion,
      scoreFamily: result.meta.scoreFamily,
      scoreThresholdsInEffect: result.meta.scoreThresholdsInEffect,
      runOwnerUid: ownerUid,
      runOwnerEmail,
      question: (params.input.question || "").substring(0, 200),
      consensusScore: params.input.consensusScore,
    });

    if (params.collection === "runs") {
      // Research deletion integrity: for a research run, the status and the governance event are written in one
      // transaction guarded by the deletion barrier. The audit row (which carries the question) is written in its own
      // guarded transaction, best-effort exactly like writeAuditEvent. A deleted or deleting run gets none of them, even if
      // this evaluation started before the deletion.
      // A human decision, or a pending "new review required" state, is never replaced by an automated evaluation. The check
      // reads the run inside the same transaction as the write, so a decision committed first always wins; the evaluation
      // is still recorded as an event, marked as not applied.
      const db = adminDb;
      // the reasons are bound to the content they were evaluated against (and to this evaluation's event id), so a
      // reader can tell reasons about an earlier version from reasons about the current one. Never recomputed later.
      const evaluatedContent = isLegacyReviewedContent(params.evaluatedContent) ? params.evaluatedContent : null;
      const { parentData, applied, notAppliedReason } = await runResearchWrite(db, params.runId, (tx, run) => {
        const current = (run.data() ?? {}) as Record<string, unknown>;
        const held = hasLegacyHumanDecision(current) || isLegacyReviewSupersededPending(current);
        // the result applies only to the exact revision it evaluated, checked against the run read in THIS
        // transaction (Firestore retries the transaction on contention and the check re-runs on the fresh read; the policy
        // is never re-evaluated here). A stale or unverifiable evaluation is recorded, attributed to the revision it
        // evaluated, and changes nothing on the run.
        const revision = held ? null : evaluationRevisionCheck(evaluatedContent, params.evaluatedUpdateTime ?? null, current, run.updateTime ?? null);
        const apply = !held && revision !== null && revision.ok;
        const eventRef = run.ref.collection("governanceEvents").doc();
        const bound = { evaluationId: eventRef.id, evaluatedContent, evaluatedAt: eventDoc.at };
        // an evaluation of THIS revision closes a pending automated supersession (its history stays in the record).
        const priorMeta = (current.governanceMeta ?? {}) as Record<string, unknown>;
        const closeAutomated = isLegacyAutomatedSupersededPending(current)
          ? { automatedSuperseded: { ...(priorMeta.automatedSuperseded as Record<string, unknown>), pending: false, resolvedAt: eventDoc.at, resolvedByEvaluationId: eventRef.id } }
          : {};
        const revisionCheckRecord = revision && revision.ok ? { revisionCheck: revision.by } : {};
        if (apply) tx.set(run.ref, { ...statusDoc, governanceMeta: { ...(statusDoc.governanceMeta as Record<string, unknown>), ...bound, ...revisionCheckRecord, ...closeAutomated } }, { merge: true });
        const notAppliedReason = held ? "human_decision_held" : revision && !revision.ok ? revision.reason : null;
        tx.create(
          eventRef,
          apply ? { ...eventDoc, evaluatedContent, revisionCheck: (revision as { ok: true; by: string }).by } : { ...eventDoc, evaluatedContent, applied: false, notAppliedReason }
        );
        return { parentData: current, applied: apply, notAppliedReason };
      });
      counted = "outcome";
      await recordEvaluationCounter(db, applied ? "applied" : outcomeForNotAppliedReason(notAppliedReason));
      const runOwnerEmail = typeof parentData.userEmail === "string" ? parentData.userEmail : "";
      await writeGuardedGovernanceAuditRow(db, params.runId, applied ? auditEvent(runOwnerEmail) : { ...auditEvent(runOwnerEmail), applied: false, notAppliedReason });
      if (!applied) {
        const held = typeof parentData.governanceStatus === "string" ? (parentData.governanceStatus as GovernanceEvalStatus) : "needs_review";
        return { governanceStatus: held };
      }
    } else {
      await adminDb.collection(params.collection).doc(params.runId).set(statusDoc, { merge: true });

      await adminDb.collection(params.collection).doc(params.runId).collection("governanceEvents").add(eventDoc);

      const parentSnap = await adminDb.collection(params.collection).doc(params.runId).get();
      const parentData = (parentSnap.data() ?? {}) as Record<string, unknown>;
      const runOwnerEmail = typeof parentData.userEmail === "string" ? parentData.userEmail : "";

      await writeAuditEvent(auditEvent(runOwnerEmail));
    }

    console.log(
      `[governance] Evaluated run ${params.runId} → ${result.status} (${result.reasons.length} reasons, policy v${policy.policyVersion})`
    );

    return { governanceStatus: result.status };
  } catch (err) {
    if (counted === "attempted") await recordEvaluationCounter(adminDb, isResearchWriteRefusedError(err) ? "refused_run_deleted" : "failed");
    console.error("[governance] Evaluation failed (non-blocking):", err);
    return null;
  }
}

/**
 * may an evaluation of one revision change the status of the run as read now? Only when the evaluated revision
 * is still the current one: the rrc-v1 content digests are equal, or — when neither read's content can be fingerprinted
 * (unsupported value or too large) — the document's update time is unchanged. Anything else is not applied.
 */
export type EvaluationRevisionCheck =
  | { ok: true; by: "content_digest" | "update_time" }
  | { ok: false; reason: "evaluated_content_superseded" | "evaluated_revision_unverifiable" };
export function evaluationRevisionCheck(
  evaluated: LegacyReviewedContent | null,
  evaluatedUpdateTime: FirebaseFirestore.Timestamp | null,
  current: Record<string, unknown>,
  currentUpdateTime: FirebaseFirestore.Timestamp | null
): EvaluationRevisionCheck {
  const now = legacyReviewedContent(current);
  if (evaluated && now) return evaluated.digest === now.digest ? { ok: true, by: "content_digest" } : { ok: false, reason: "evaluated_content_superseded" };
  // Fingerprintable on one read only: the content changed between the two reads.
  if (evaluated || now) return { ok: false, reason: "evaluated_content_superseded" };
  if (evaluatedUpdateTime && currentUpdateTime) {
    return evaluatedUpdateTime.isEqual(currentUpdateTime) ? { ok: true, by: "update_time" } : { ok: false, reason: "evaluated_content_superseded" };
  }
  return { ok: false, reason: "evaluated_revision_unverifiable" };
}
