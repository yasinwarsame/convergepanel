/**
 * Lightweight read of governance fields on a user's run or verification document.
 */

import { legacyDecisionProvenance, governanceVersionStateFor, legacyReviewBinding } from "@/lib/governance/legacyReviewBinding";
import { NextRequest, NextResponse } from "next/server";
import { resolveRequestIdentity } from "@/lib/auth/resolveRequestIdentity";
import { logIdentityResolutionFailure } from "@/lib/auth/identityResolutionTelemetry";
import { adminDb } from "@/lib/firebase/admin";
import { isWorkspaceBoundVerificationArtifact } from "@/lib/verification/verificationArtifactScope";
import { validateRunWorkspaceAssociation } from "@/lib/workspaces/runWorkspaceIntegrity";
import { logger } from "@/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Auth Identity Consistency Remediation, Step 7 — resolves via the
// shared, hardened resolver rather than this route's own duplicated
// cookie-first logic. Response shape for auth failures is unchanged.
async function getUid(req: NextRequest): Promise<string | NextResponse> {
  const identity = await resolveRequestIdentity(req);
  if (identity.status === "authenticated") return identity.uid;
  logIdentityResolutionFailure({ route: "GET /api/user/run-governance", method: "GET", failureCategory: identity.reason });
  if (identity.reason === "missing_credentials") {
    return NextResponse.json(
      { ok: false, errorCode: "unauthorized", message: "Please sign in." },
      { status: 401 }
    );
  }
  return NextResponse.json(
    { ok: false, errorCode: "auth_error", message: "Authentication failed." },
    { status: 401 }
  );
}

export async function GET(req: NextRequest) {
  const uidOrRes = await getUid(req);
  if (uidOrRes instanceof NextResponse) return uidOrRes;
  const uid = uidOrRes;

  if (!adminDb) {
    return NextResponse.json(
      { ok: false, errorCode: "internal_error", message: "Database unavailable." },
      { status: 500 }
    );
  }

  const { searchParams } = req.nextUrl;
  const runId = (searchParams.get("runId") ?? "").trim();
  const collection = searchParams.get("collection") as "runs" | "verifications" | "videoVerifications" | null;

  if (!runId) {
    return NextResponse.json(
      { ok: false, errorCode: "validation_error", message: "runId is required." },
      { status: 400 }
    );
  }
  if (collection !== "runs" && collection !== "verifications" && collection !== "videoVerifications") {
    return NextResponse.json(
      {
        ok: false,
        errorCode: "validation_error",
        message: 'collection must be "runs", "verifications", or "videoVerifications".',
      },
      { status: 400 }
    );
  }

  try {
    const snap = await adminDb.collection(collection).doc(runId).get();

    if (!snap.exists) {
      return NextResponse.json(
        { ok: false, errorCode: "not_found", message: "Document not found." },
        { status: 404 }
      );
    }

    const data = snap.data() as Record<string, unknown>;

    // TEAM-VERIFICATION-PARITY-R1 — this Personal route never serves a
    // Workspace-bound Claim/Video artifact, to its creator or anyone else.
    // Concealed exactly like a missing document, BEFORE the owner comparison
    // and before any reviewer enrichment. Team governance presentation is a
    // Team-native concern.
    if (collection !== "runs" && isWorkspaceBoundVerificationArtifact(data)) {
      return NextResponse.json(
        { ok: false, errorCode: "not_found", message: "Document not found." },
        { status: 404 }
      );
    }

    const owner =
      (typeof data.userId === "string" && data.userId.trim()) ||
      (typeof data.uid === "string" && data.uid.trim()) ||
      "";
    if (owner !== uid) {
      return NextResponse.json(
        { ok: false, errorCode: "forbidden", message: "Access denied." },
        { status: 403 }
      );
    }

    // Phase 4B — Mandatory Workspace Integrity for `runs`, requester-
    // independent, before any governance field is returned. Workspace-bound
    // `verifications`/`videoVerifications` rows were already concealed above
    // (TEAM-VERIFICATION-PARITY-R1); a Personal verification row carries no
    // Workspace association to validate.
    if (collection === "runs") {
      const integrity = await validateRunWorkspaceAssociation(data);
      if (integrity.classification === "invalid") {
        logger.warn("[user/run-governance] workspace_run_integrity_failed", { runId, reason: integrity.reason });
        return NextResponse.json(
          { ok: false, errorCode: "not_found", message: "Document not found." },
          { status: 404 }
        );
      }
    }

    // Research runs: an earlier decision is never returned as describing changed content.
    const binding = collection === "runs" ? legacyReviewBinding(data as Record<string, unknown>) : null;
    // a decision made on earlier content keeps its reviewer and date as HISTORY (the client words
    // it as not covering this version); only its comment is withheld, so it is never read as feedback on this content.
    const attributionWithheld = binding === "content_changed";
    const reviewedBy =
      typeof data.governanceReviewedBy === "string" && data.governanceReviewedBy.trim()
        ? data.governanceReviewedBy.trim()
        : null;

    let governanceReviewerEmail: string | null = null;
    if (reviewedBy) {
      try {
        const ru = await adminDb.collection("users").doc(reviewedBy).get();
        const em = ru.data()?.email;
        if (typeof em === "string" && em.trim()) governanceReviewerEmail = em.trim();
      } catch {
        /* optional enrichment */
      }
    }

    const reasons = Array.isArray(data.governanceReasons)
      ? (data.governanceReasons as unknown[]).filter((x): x is string => typeof x === "string")
      : [];

    const provenance = legacyDecisionProvenance(data); // computed once (it may hash the whole run)
    const versionState = governanceVersionStateFor(collection, data);
    const status = data.governanceStatus;
    const governanceStatus =
      status === "approved" || status === "needs_review" || status === "blocked" ? status : null;

    return NextResponse.json({
      ok: true,
      governanceStatus,
      governanceReasons: reasons,
      governanceReviewedBy: reviewedBy,
      governanceReviewerEmail,
      governanceReviewedAt: reviewedBy && typeof data.governanceReviewedAt === "string" ? data.governanceReviewedAt : null,
      governanceReviewComment:
        !attributionWithheld && typeof data.governanceReviewComment === "string" ? data.governanceReviewComment : null,
      // Research runs: whether the recorded decision was made on the current report content. (Other collections: absent,
      // so their responses are unchanged.)
      ...(binding !== null ? { governanceReviewBinding: binding } : {}),
      // who made the current decision, derived here from the stored record (the one authoritative source), so the
      // result page never infers it from whether a reviewer's name reached the browser. Never accepted from a client.
      governanceDecidedBy: provenance.decidedBy,
      // Research runs only: how that decision relates to the current report version (null = verified current / not
      // versioned; "not_current" = an earlier version; "not_bound" = version not verified). Claims and videos have no
      // report versions, so it is always null for them.
      governanceDecisionVersion: collection === "runs" ? provenance.versionBinding : null,
      // the single authoritative version state the client labels from (absent/unknown = unverified).
      ...(versionState ? { governanceVersionState: versionState } : {}),
    });
  } catch (e: unknown) {
    logger.error("[user/run-governance] read failed", { error: (e as Error)?.message });
    return NextResponse.json(
      { ok: false, errorCode: "internal_error", message: "Could not load governance status." },
      { status: 500 }
    );
  }
}
