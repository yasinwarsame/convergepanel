/**
 * Team Project Backend, Phase 8C-A — `GET /api/workspaces/{workspaceId}/projects`
 * (list, active by default) and `POST /api/workspaces/{workspaceId}/projects`
 * (create). Gated by `TEAM_WORKSPACES_ENABLED`/`TEAM_WORKSPACES_CANARY_UIDS`
 * only — no separate `TEAM_PROJECTS_ENABLED` flag is introduced in this
 * slice (Section 10).
 *
 * GET is read-only and uses the existing, unmodified `resolveWorkspaceAccess()`
 * (Phase 8B) as its authoritative gate — no transaction-time
 * re-authorization is needed for a read (Section 6). POST uses the NEW
 * transaction-scoped `createTeamProject()` exclusively; `resolveWorkspaceAccess()`
 * is never used as an authoritative gate for a write (Section 12).
 */

import { NextRequest, NextResponse } from "next/server";
import { resolveRequestIdentity } from "@/lib/auth/resolveRequestIdentity";
import { logIdentityResolutionFailure } from "@/lib/auth/identityResolutionTelemetry";
import { resolveWorkspaceAccess } from "@/lib/workspaces/resolveWorkspaceAccess";
import { invalidRequestBodyResponse, unexpectedFieldResponse, internalErrorResponse } from "@/lib/workspaces/teamWorkspaceErrorResponse";
import { invalidProjectNameResponse, invalidProjectListStatusResponse, tooManyProjectsResponse } from "@/lib/projects/projectErrorResponse";
import { invalidAssigneeFilterResponse } from "@/lib/projects/assignmentErrorResponse";
import { teamProjectAuthorizationDeniedResponse, teamWorkspaceReadNotFoundResponse } from "@/lib/projects/teamProjectErrorResponse";
import { parseProjectListStatusQuery } from "@/lib/projects/projectListStatusQuery";
import { parseCreateProjectBody } from "@/lib/projects/projectMutationBody";
import { validateProjectName } from "@/lib/projects/projectName";
import { listTeamProjects } from "@/lib/projects/listTeamProjects";
import { enrichTeamProjectDtos } from "@/lib/workspaces/teamProjectAssigneeEnrichment";
import { parseAssigneeFilterQuery } from "@/lib/projects/assigneeFilterQuery";
import { resolveAssigneeFilterForCaller } from "@/lib/workspaces/assigneeFilterResolution";
import { createTeamProject } from "@/lib/firestore/teamProjects";
import { countProjectsInWorkspace } from "@/lib/firestore/projects";
import { writeTeamProjectEventSafely as writeSafely } from "@/lib/projects/writeTeamProjectEventSafely";
import { checkRateLimit } from "@/lib/security/rateLimit";
import { logger } from "@/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_PROJECTS_PER_WORKSPACE = 200;

async function getUid(req: NextRequest, method: "GET" | "POST"): Promise<string | NextResponse> {
  const identity = await resolveRequestIdentity(req);
  if (identity.status === "authenticated") return identity.uid;
  logIdentityResolutionFailure({ route: `${method} /api/workspaces/[workspaceId]/projects`, method, failureCategory: identity.reason });
  if (identity.reason === "missing_credentials") {
    return NextResponse.json({ ok: false, errorCode: "unauthorized", message: "Please sign in." }, { status: 401 });
  }
  return NextResponse.json({ ok: false, errorCode: "auth_error", message: "Authentication failed." }, { status: 401 });
}

export async function GET(req: NextRequest, { params: paramsPromise }: { params: Promise<{ workspaceId: string }> }) {
  const params = await paramsPromise;
  const uidOrRes = await getUid(req, "GET");
  if (uidOrRes instanceof NextResponse) return uidOrRes;
  const uid = uidOrRes;
  const workspaceId = params.workspaceId;

  const access = await resolveWorkspaceAccess({ uid, workspaceId });
  if (!access.granted) {
    // Phase 10C.1A: `team_workspaces_disabled` (rollout non-admission) is
    // concealed identically to every other denial reason — previously it
    // returned the distinct shared 503, letting a caller who already knows
    // this Workspace ID distinguish "not admitted" from "admitted but I
    // have no access."
    const { status, body } = teamWorkspaceReadNotFoundResponse();
    return NextResponse.json(body, { status });
  }
  if (access.workspaceType !== "team") {
    const { status, body } = teamWorkspaceReadNotFoundResponse();
    return NextResponse.json(body, { status });
  }
  // Centralized capability map only — never a hardcoded role comparison.
  if (!access.capabilities.includes("projects.read")) {
    const { status, body } = teamProjectAuthorizationDeniedResponse("insufficient_capability");
    return NextResponse.json(body, { status });
  }

  const { searchParams } = req.nextUrl;
  const limit = Math.min(MAX_LIMIT, Math.max(1, parseInt(searchParams.get("limit") || String(DEFAULT_LIMIT), 10) || DEFAULT_LIMIT));
  const cursorRaw = searchParams.get("cursor");
  const statusResult = parseProjectListStatusQuery(searchParams);
  if (!statusResult.ok) {
    const { status: httpStatus, body } = invalidProjectListStatusResponse();
    return NextResponse.json(body, { status: httpStatus });
  }

  // Project/Research Assignment — `?assignee=me` only; the uid is the
  // caller's OWN authenticated identity, never a query-supplied value.
  const assigneeResult = parseAssigneeFilterQuery(searchParams);
  if (!assigneeResult.ok) {
    const { status: httpStatus, body } = invalidAssigneeFilterResponse();
    return NextResponse.json(body, { status: httpStatus });
  }

  const assigneeFilter = resolveAssigneeFilterForCaller({ filter: assigneeResult.filter, uid, capabilities: access.capabilities, target: "project" });
  if (assigneeFilter.kind === "empty") {
    return NextResponse.json({ ok: true, items: [], hasMore: false });
  }

  const assigneeUid = assigneeFilter.kind === "uid" ? assigneeFilter.uid : undefined;
  // Owner contract (2026-11-02): "assigned to me" also includes Projects containing research assigned to the caller.
  // That second link counts only while the caller could currently be a research assignee and read research (the same
  // D4 rule as the research "assigned to me" view): otherwise those run assignments are stale and add nothing. This
  // narrows a list the caller can already read in full; it grants nothing.
  const includeAssignedResearch =
    assigneeUid !== undefined &&
    access.capabilities.includes("research.read") &&
    resolveAssigneeFilterForCaller({ filter: assigneeResult.filter, uid, capabilities: access.capabilities, target: "run" }).kind === "uid";
  const result = await listTeamProjects({ workspaceId, limit, cursorRaw, status: statusResult.status, assigneeUid, includeAssignedResearch });
  switch (result.status) {
    case "ok":
      return NextResponse.json({
        ok: true,
        items: await enrichTeamProjectDtos(workspaceId, result.items),
        hasMore: result.hasMore,
        ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      });
    case "invalid_cursor":
      return NextResponse.json({ ok: false, errorCode: "invalid_cursor", message: "This page link is no longer valid." }, { status: 400 });
    case "integrity_violation":
    case "lookup_failed": {
      const { status, body } = internalErrorResponse();
      return NextResponse.json(body, { status });
    }
  }
}

export async function POST(req: NextRequest, { params: paramsPromise }: { params: Promise<{ workspaceId: string }> }) {
  const params = await paramsPromise;
  const uidOrRes = await getUid(req, "POST");
  if (uidOrRes instanceof NextResponse) return uidOrRes;
  const uid = uidOrRes;
  const workspaceId = params.workspaceId;

  const rateLimitResult = await checkRateLimit({ maxRequests: 20, windowSeconds: 60, identifier: `team-project-create:${uid}` });
  if (!rateLimitResult.allowed) {
    return NextResponse.json({ ok: false, errorCode: "rate_limited", message: "Too many requests. Please try again shortly." }, { status: 429 });
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    const { status, body } = invalidRequestBodyResponse();
    return NextResponse.json(body, { status });
  }

  const parsedBody = parseCreateProjectBody(rawBody);
  if (!parsedBody.ok) {
    const { status, body } = parsedBody.reason === "unknown_field" ? unexpectedFieldResponse() : invalidRequestBodyResponse();
    return NextResponse.json(body, { status });
  }

  const nameResult = validateProjectName(parsedBody.name);
  if (!nameResult.ok) {
    const { status, body } = invalidProjectNameResponse();
    return NextResponse.json(body, { status });
  }

  // Best-effort abuse/storage guard — same non-authoritative posture as
  // the Personal create route's identical guard; never blocks on its own
  // failure, never itself an authorization decision.
  const countResult = await countProjectsInWorkspace(workspaceId);
  if (countResult.status === "ok" && countResult.count >= MAX_PROJECTS_PER_WORKSPACE) {
    const { status, body } = tooManyProjectsResponse();
    return NextResponse.json(body, { status });
  }
  if (countResult.status !== "ok") {
    logger.warn("[workspaces/projects] Project count guard failed, proceeding without it (fail-open on this specific abuse guard, not on authorization)", { workspaceId });
  }

  const createResult = await createTeamProject({ uid, workspaceId, name: nameResult.name });
  switch (createResult.status) {
    case "created": {
      // Best-effort — see writeSafely()'s own comment. An event-write
      // failure must never turn this already-successful response into a
      // failure (Section 9/Mutation P).
      await writeSafely({ eventType: "project_created", actorUid: uid, workspaceId, projectId: createResult.project.id });
      return NextResponse.json({ ok: true, project: (await enrichTeamProjectDtos(workspaceId, [createResult]))[0] }, { status: 201 });
    }
    case "created_projection_unavailable": {
      // The canonical Firestore transaction ALREADY committed — the
      // Project genuinely exists. Only the best-effort post-commit
      // projection read failed. This must never be reported as an
      // ordinary failure a client might safely retry (Section 5/7):
      // retrying `createTeamProject()` would allocate a NEW opaque
      // Project id and create a genuine duplicate. Still 201 (the
      // mutation succeeded); `updateTime: null` signals no fresh OCC
      // token is available from this response — the client must obtain
      // one via an ordinary canonical read (e.g. GET this same route)
      // before its NEXT mutation on this Project, never by repeating
      // this create.
      await writeSafely({ eventType: "project_created", actorUid: uid, workspaceId, projectId: createResult.project.id });
      return NextResponse.json(
        {
          ok: true,
          project: (await enrichTeamProjectDtos(workspaceId, [{ project: createResult.project, documentUpdateTime: null }]))[0],
          projectionUnavailable: true,
          message: "The Project was created, but we couldn't confirm its latest state. Refresh to load the current version before making further changes.",
        },
        { status: 201 }
      );
    }
    case "team_workspaces_disabled": {
      // Phase 10C.1A: concealed identically to "unauthorized" below, not a
      // distinct 503 — closes the rollout-admission oracle for this route.
      const { status, body } = teamProjectAuthorizationDeniedResponse("team_workspaces_disabled");
      return NextResponse.json(body, { status });
    }
    case "unauthorized": {
      const { status, body } = teamProjectAuthorizationDeniedResponse(createResult.reason);
      return NextResponse.json(body, { status });
    }
    case "firestore_unavailable":
    case "create_failed": {
      const { status, body } = internalErrorResponse();
      return NextResponse.json(body, { status });
    }
  }
}
