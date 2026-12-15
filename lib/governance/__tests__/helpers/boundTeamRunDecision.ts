/**
 * Test fixture: a `teamRuns.humanDecision` as the decision route writes it, built through the real evaluator
 * (lib/governance/teamRunDecisionIntegrity.ts) so a fixture can never carry a binding the writer would not produce.
 */
import { evaluateTeamRunDecision, type StoredTeamRunDecision, type TeamRunDecisionAction } from "@/lib/governance/teamRunDecisionIntegrity";

export function boundTeamRunDecision(
  projectionId: string,
  projection: Record<string, unknown>,
  opts: { action?: TeamRunDecisionAction; decidedBy?: string; nowIso?: string; run?: Record<string, unknown> | null } = {}
): StoredTeamRunDecision {
  const result = evaluateTeamRunDecision({
    callerUid: opts.decidedBy ?? "admin-uid",
    callerTeamId: String(projection.teamId),
    projectionId,
    projection: { ...projection, humanDecision: undefined },
    request: { action: opts.action ?? "approved", notes: "", expectedDecidedAt: null },
    canonicalInLegacyDomain: true,
    run: opts.run ?? null,
    newerProjectionExists: false,
    decisionId: `decision-${projectionId}`,
    nowIso: opts.nowIso ?? "2026-07-27T01:00:00.000Z",
  });
  if (!result.ok) throw new Error(`fixture refused: ${result.code}`);
  return result.humanDecision;
}
