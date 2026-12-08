/**
 * REHEARSAL / EXPERIMENTAL — not approved implementation. NOT wired to any route (no app/ file).
 *
 * GET /v1/models handler as a plain function so the security contract can be tested without exposing
 * an endpoint. Precedence (evidence file 116 item B, PROPOSED; rows 1/2/6 rate limiting not built):
 *   0 switch off            → 404, before reading headers, secrets or the store
 *   3 pepper failure        → 503 api_unavailable for EVERY request (B-1 / P-1, approved for local test)
 *   3 store failure         → 503 only for a request that actually reaches a store read (CD-2); a
 *                             malformed or missing token never reads the store and stays 401
 *   4 credential failures   → 401 invalid_api_key (byte-identical apart from request_id)
 *   5 suspended             → 403 org_suspended
 *   8 live key without plan → 403 live_key_requires_plan (API_PLANS empty → every live key)
 *   7 missing models:read   → 403 insufficient_scope   (plan before scope: CD-3, PRD §7.2)
 *   any exception inside the guard → 503 (CD-4); unexpected error outside the guard (request-id generation,
 *   or after authentication) → 500
 *   internal_error (generic; no message, stack, credential or tenant identifier)
 */
import { apiErrorResponse } from "@/lib/apiPlatform/errors";
import { requireApiPrincipal, type PrincipalDeps } from "@/lib/apiPlatform/principal";
import { MODEL_CATALOG_V1_JSON } from "@/lib/apiPlatform/modelCatalog";
import { isServerRequestId } from "@/lib/apiPlatform/requestId";

export interface ModelsHandlerDeps {
  /**
   * Compile-time switch in a real route (API_PLATFORM_DATA_PLANE_ENABLED); injected here for tests.
   * Optional and default OFF: omitted, undefined or any value other than the boolean `true` → 404.
   */
  readonly enabled?: boolean;
  readonly principal: PrincipalDeps;
  readonly newRequestId: () => string;
  /** Test seam for the post-authentication path; production would use MODEL_CATALOG_V1_JSON directly. */
  readonly catalogJson?: () => string;
}

/**
 * Empty 404 with no API headers and no body. A future route that mounts this handler must still prove it is
 * indistinguishable from the framework's own 404 for an unknown path; that is not established here (no route exists).
 */
const notFound = (): Response => new Response(null, { status: 404 });

/** Used only if request-id generation itself throws. Fixed, never derived from the request. */
export const UNAVAILABLE_REQUEST_ID = "req_unavailable";

export async function handleListModels(req: Request, deps: ModelsHandlerDeps): Promise<Response> {
  if (deps.enabled !== true) return notFound();
  let requestId = UNAVAILABLE_REQUEST_ID;
  try {
    // R7: request-id generation sits inside the exception boundary, so no failure escapes as a rejection.
    // N1: a generated id that is not a well-formed server id is never used (it could make the error response itself
    // throw as an illegal header value); it is treated as a generation failure and the fixed placeholder is kept.
    const generated = deps.newRequestId();
    if (!isServerRequestId(generated)) throw new Error("request id unavailable");
    requestId = generated;
    // The guard never throws (its own failures are 503 api_unavailable); it is inside the boundary regardless.
    const decision = await requireApiPrincipal(req.headers, "models:read", deps.principal);
    if (!decision.ok) return apiErrorResponse(decision.code, requestId);
    const body = (deps.catalogJson ?? (() => MODEL_CATALOG_V1_JSON))();
    return new Response(body, {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store", "x-request-id": requestId },
    });
  } catch {
    return apiErrorResponse("internal_error", requestId);
  }
}
