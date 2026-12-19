/**
 * Team Project Backend, Phase 8C-A — `POST /api/workspaces/{workspaceId}/projects/{projectId}/archive`.
 * Mirrors the Personal archive route's dedicated-action-endpoint shape;
 * the lifecycle-transition precondition (`status === "active"`) is
 * validated INSIDE `updateTeamProjectFields()`'s transaction, using the
 * Project state read through that same transaction — not at this route
 * layer, unlike the Personal route (see `lib/firestore/teamProjects.ts`
 * for why: Team authorization is transaction-scoped, so the Project read
 * that would otherwise happen here happens inside the transaction instead).
 */

import { NextRequest, NextResponse } from "next/server";
import { resolveRequestIdentity } from "@/lib/auth/resolveRequestIdentity";
import { logIdentityResolutionFailure } from "@/lib/auth/identityResolutionTelemetry";
import { parseStatusTransitionBody } from "@/lib/projects/projectMutationBody";
import { validateUpdateTimeToken } from "@/lib/projects/updateTimeToken";
import { updateTeamProjectFields } from "@/lib/firestore/teamProjects";
import { enrichTeamProjectDtos } from "@/lib/workspaces/teamProjectAssigneeEnrichment";
import { writeTeamProjectEventSafely as writeSafely } from "@/lib/projects/writeTeamProjectEventSafely";
import { invalidRequestBodyResponse, unexpectedFieldResponse, invalidUpdateTimeResponse, internalErrorResponse } from "@/lib/workspaces/teamWorkspaceErrorResponse";
import { staleUpdateTimeConflictResponse } from "@/lib/projects/projectErrorResponse";
import { teamProjectAuthorizationDeniedResponse, teamProjectNotFoundConcealedResponse, teamProjectInvalidStatusTransitionResponse } from "@/lib/projects/teamProjectErrorResponse";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function getUid(req: NextRequest): Promise<string | NextResponse> {
  const identity = await resolveRequestIdentity(req);
  if (identity.status === "authenticated") return identity.uid;
  logIdentityResolutionFailure({ route: "POST /api/workspaces/[workspaceId]/projects/[projectId]/archive", method: "POST", failureCategory: identity.reason });
  if (identity.reason === "missing_credentials") {
    return NextResponse.json({ ok: false, errorCode: "unauthorized", message: "Please sign in." }, { status: 401 });
  }
  return NextResponse.json({ ok: false, errorCode: "auth_error", message: "Authentication failed." }, { status: 401 });
}

export async function POST(req: NextRequest, { params: paramsPromise }: { params: Promise<{ workspaceId: string; projectId: string }> }) {
  const params = await paramsPromise;
  const uidOrRes = await getUid(req);
  if (uidOrRes instanceof NextResponse) return uidOrRes;
  const uid = uidOrRes;
  const { workspaceId, projectId } = params;

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    const { status, body } = invalidRequestBodyResponse();
    return NextResponse.json(body, { status });
  }

  const parsedBody = parseStatusTransitionBody(rawBody);
  if (!parsedBody.ok) {
    const { status, body } = parsedBody.reason === "unknown_field" ? unexpectedFieldResponse() : invalidRequestBodyResponse();
    return NextResponse.json(body, { status });
  }

  const tokenResult = validateUpdateTimeToken(parsedBody.expectedUpdateTime);
  if (!tokenResult.ok) {
    const { status, body } = invalidUpdateTimeResponse();
    return NextResponse.json(body, { status });
  }

  const updateResult = await updateTeamProjectFields({
    uid,
    workspaceId,
    projectId,
    mutation: { kind: "archive" },
    expectedUpdateTime: tokenResult.timestamp,
  });

  switch (updateResult.status) {
    case "updated":
      await writeSafely({ eventType: "project_archived", actorUid: uid, workspaceId, projectId });
      return NextResponse.json({ ok: true, project: (await enrichTeamProjectDtos(workspaceId, [{ project: updateResult.project, documentUpdateTime: updateResult.documentUpdateTime }]))[0] });
    case "updated_projection_unavailable": {
      await writeSafely({ eventType: "project_archived", actorUid: uid, workspaceId, projectId });
      return NextResponse.json({
        ok: true,
        project: (await enrichTeamProjectDtos(workspaceId, [{ project: updateResult.project, documentUpdateTime: null }]))[0],
        projectionUnavailable: true,
        message: "The archive was applied, but we couldn't confirm the latest state. Refresh to load the current version before making further changes.",
      });
    }
    case "team_workspaces_disabled": {
      // Phase 10C.1A: concealed identically to "unauthorized" below.
      const { status, body } = teamProjectAuthorizationDeniedResponse("team_workspaces_disabled");
      return NextResponse.json(body, { status });
    }
    case "unauthorized": {
      const { status, body } = teamProjectAuthorizationDeniedResponse(updateResult.reason);
      return NextResponse.json(body, { status });
    }
    case "project_not_found": {
      const { status, body } = teamProjectNotFoundConcealedResponse();
      return NextResponse.json(body, { status });
    }
    case "invalid_transition": {
      const { status, body } = teamProjectInvalidStatusTransitionResponse();
      return NextResponse.json(body, { status });
    }
    case "precondition_failed": {
      const { status, body } = staleUpdateTimeConflictResponse();
      return NextResponse.json(body, { status });
    }
    case "firestore_unavailable":
    case "update_failed": {
      const { status, body } = internalErrorResponse();
      return NextResponse.json(body, { status });
    }
  }
}
