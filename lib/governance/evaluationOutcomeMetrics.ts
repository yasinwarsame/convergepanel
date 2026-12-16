/**
 * aggregate, privacy-preserving counters for legacy research-run policy evaluations.
 *
 * One document per UTC day, `opsMetrics/governanceEvaluation/days/{YYYY-MM-DD}`, holding ONLY integer counters (no run
 * id, user id, email, report text, reasons or comments). Each call of evaluateAndStoreGovernance for a research run
 * increments `attempted` once and exactly one outcome once, AFTER its transaction has settled — so Firestore's automatic
 * transaction retries (which re-run only the transaction body) can never double-count. Best-effort: a counter failure is
 * logged and never affects the evaluation. Server-only; Firestore rules deny all client access (default deny).
 * Operations read: authorized operators read these day documents through IAM-governed Firestore access (Firebase console
 * or Admin tooling); no new application route is added, so the privileged route surface is unchanged.
 */
import "server-only";
import { FieldValue } from "firebase-admin/firestore";
import { logger } from "@/lib/logger";

export const EVALUATION_OUTCOMES = ["applied", "refused_stale", "refused_unverifiable", "held_by_human_review", "refused_run_deleted", "failed"] as const;
export type EvaluationOutcome = (typeof EVALUATION_OUTCOMES)[number];
export const EVALUATION_COUNTERS = ["attempted", ...EVALUATION_OUTCOMES] as const;
export type EvaluationCounter = (typeof EVALUATION_COUNTERS)[number];

export const evaluationMetricsDayId = (d: Date): string => d.toISOString().slice(0, 10);
export const evaluationMetricsDayRef = (db: FirebaseFirestore.Firestore, dayId: string) =>
  db.collection("opsMetrics").doc("governanceEvaluation").collection("days").doc(dayId);

/** Maps the evaluation transaction's not-applied reason to its counter. */
export function outcomeForNotAppliedReason(reason: string | null): EvaluationOutcome {
  if (reason === "human_decision_held") return "held_by_human_review";
  if (reason === "evaluated_content_superseded") return "refused_stale";
  if (reason === "evaluated_revision_unverifiable") return "refused_unverifiable";
  return "failed";
}

export async function recordEvaluationCounter(db: FirebaseFirestore.Firestore | null | undefined, counter: EvaluationCounter, now: Date = new Date()): Promise<void> {
  // Structured, content-free log line: the counter name only.
  logger.info("[governance/evaluationOutcome]", { counter });
  if (!db) return;
  try {
    const day = evaluationMetricsDayId(now);
    await evaluationMetricsDayRef(db, day).set({ day, [counter]: FieldValue.increment(1) }, { merge: true });
  } catch (err) {
    logger.warn("[governance/evaluationOutcome] counter write failed", { counter, error: (err as Error)?.message?.slice(0, 120) });
  }
}
