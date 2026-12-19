/**
 * HTTP API route (teams/runs/[runId]/decision): server handler, auth, and JSON responses.
 *
 * Records a Team administrator's decision on a legacy `teamRuns` projection. Every rule that decides whether the
 * decision may be recorded is evaluated inside one transaction, against the state read in that transaction
 * (lib/governance/teamRunDecisionIntegrity.ts); the decision and its audit record are committed together.
 */

import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { adminDb } from "@/lib/firebase/admin";
import { assertResearchWritable, isResearchWriteRefusedError } from "@/lib/firestore/researchDeletionBarrier";
import { runIsLegacyOnlyForReviewMutation } from "@/lib/governance/legacyReviewRunAuthority";
import { evaluateTeamRunDecision, parseTeamRunDecisionRequest, type TeamRunDecisionRefusal } from "@/lib/governance/teamRunDecisionIntegrity";
import { strictTimestampMillis } from "@/lib/governance/legacyReviewBinding";
import { isWorkspaceBoundVerificationArtifact } from "@/lib/verification/verificationArtifactScope";
import { logger } from "@/lib/logger";
import {
  getRequestUid,
  loadUserAndTeam,
  memberRole,
  isTeamAdmin,
} from "@/lib/teams/teamApiAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function errorResponse(status: number, code: string, message: string) {
  return NextResponse.json({ ok: false, error: { code, message } }, { status });
}

class DecisionRefused extends Error {
  constructor(readonly refusal: TeamRunDecisionRefusal) {
    super(refusal.code);
  }
}

export async function POST(
  req: NextRequest,
  { params: paramsPromise }: { params: Promise<{ runId: string }> }
) {
  const params = await paramsPromise;
  const uidOrRes = await getRequestUid(req);
  if (uidOrRes instanceof NextResponse) return uidOrRes;
  const uid = uidOrRes;

  const teamRunId = params.runId;
  if (!teamRunId || teamRunId.includes("/") || teamRunId === "." || teamRunId === "..") {
    return errorResponse(400, "bad_request", "runId required");
  }

  if (!adminDb) {
    return errorResponse(500, "internal_error", "Database unavailable.");
  }

  const ctx = await loadUserAndTeam(uid);
  if (!ctx?.team) {
    return errorResponse(403, "forbidden", "Team access required");
  }

  const role = memberRole(uid, ctx.team);
  if (!isTeamAdmin(role)) {
    return errorResponse(403, "insufficient_role", "Admin access required");
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return errorResponse(400, "bad_request", "Invalid JSON.");
  }
  const parsed = parseTeamRunDecisionRequest(rawBody);
  if (!parsed.ok) return errorResponse(parsed.status, parsed.code, parsed.message);

  const db = adminDb;
  const teamId = ctx.team.id;
  const ref = db.collection("teamRuns").doc(teamRunId);
  const decisionId = randomUUID();

  let result;
  try {
    result = await db.runTransaction(async (tx) => {
      // ---- reads (all before any write) ----
      const doc = await tx.get(ref);
      if (!doc.exists) throw new DecisionRefused({ ok: false, status: 404, code: "not_found", message: "Run not found." });
      const projection = doc.data() as Record<string, unknown>;
      if (projection.teamId !== teamId) {
        throw new DecisionRefused({ ok: false, status: 403, code: "forbidden", message: "Team access required" });
      }

      const runId = typeof projection.runId === "string" && projection.runId ? projection.runId : null;
      const verificationId = typeof projection.verificationId === "string" && projection.verificationId ? projection.verificationId : null;

      let canonicalInLegacyDomain = false;
      let run: Record<string, unknown> | null = null;
      let newerProjectionExists = false;
      if (projection.adaptive !== true && runId && !verificationId) {
        // Research deletion integrity: a research projection is decided only while its run is writable.
        const runSnap = await assertResearchWritable(tx, db, runId);
        run = (runSnap.data() as Record<string, unknown> | undefined) ?? null;
        canonicalInLegacyDomain = runIsLegacyOnlyForReviewMutation(run);
        const projectedMs = strictTimestampMillis(projection.timestamp);
        const siblings = await tx.get(db.collection("teamRuns").where("runId", "==", runId));
        newerProjectionExists = siblings.docs.some((s) => {
          if (s.id === teamRunId) return false;
          const other = s.data() as Record<string, unknown>;
          if (other.teamId !== teamId || other.adaptive === true) return false;
          const otherMs = strictTimestampMillis(other.timestamp);
          // an unreadable version time on either side cannot prove this projection current.
          return projectedMs === null || otherMs === null || otherMs > projectedMs;
        });
      } else if (projection.adaptive !== true && verificationId && !runId) {
        const verification = await tx.get(db.collection("verifications").doc(verificationId));
        canonicalInLegacyDomain = verification.exists && !isWorkspaceBoundVerificationArtifact(verification.data());
      }

      const evaluation = evaluateTeamRunDecision({
        callerUid: uid,
        callerTeamId: teamId,
        projectionId: teamRunId,
        projection,
        request: parsed.request,
        canonicalInLegacyDomain,
        run,
        newerProjectionExists,
        decisionId,
        nowIso: new Date().toISOString(),
      });
      if (!evaluation.ok) throw new DecisionRefused(evaluation);

      // ---- writes: the decision and its audit record commit together ----
      const hd = evaluation.humanDecision;
      tx.update(ref, { humanDecision: hd });
      tx.create(db.collection("admin_audit_logs").doc(`team-run-decision:${decisionId}`), {
        action: "team_run_decision_recorded",
        byUid: uid,
        at: hd.decidedAt,
        teamId,
        teamRunId,
        runId: hd.integrity.runId,
        verificationId: hd.integrity.verificationId,
        collection: "teamRuns",
        prevAction: evaluation.previousAction,
        nextAction: hd.action,
        decidedByRecordOwner: hd.integrity.decidedByRecordOwner,
        decisionId,
        projectionCreatedAt: hd.integrity.projectionCreatedAt,
        runSynthesizedAt: hd.integrity.runSynthesizedAt,
        outcome: "success",
        source: "legacy_team_review",
      });
      return hd;
    });
  } catch (err) {
    if (err instanceof DecisionRefused) {
      const r = err.refusal;
      if (r.status === 403 || r.status === 409) {
        // Metadata only: never the record's query, notes or owner.
        logger.info("[teams/runs/decision] Decision refused", { code: r.code });
      }
      return errorResponse(r.status, r.code, r.message);
    }
    if (isResearchWriteRefusedError(err)) return errorResponse(404, "not_found", "Run not found.");
    throw err;
  }

  return NextResponse.json({ ok: true, humanDecision: result });
}
