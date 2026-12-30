/**
 * Admin provider-key status (G-15 security correction).
 *
 * GET /api/admin/keys — SYSTEM_ADMIN only (requirePrivilegedAccess, the LIVE `admin` custom claim, bearer only; never
 * email-derived). Returns, per panel provider, ONLY whether an API key is present in the deployment environment.
 *
 * - No credential value, mask, prefix, suffix or length is returned or logged.
 * - "configured" means present, NOT operationally verified: the response says so (`verified: false`).
 * - Read-only. There is no write method: the former POST stored plaintext provider keys in Firestore
 *   (`appConfig/modelKeys`) that no connector ever read, while reporting them as "configured". Provider keys are
 *   managed in the deployment environment only. Next.js answers any other method with 405.
 */

import { NextRequest, NextResponse } from "next/server";
import { privilegedDenialResponse, requirePrivilegedAccess } from "@/lib/admin/privilegedAccess";
import { providerCredentialPresence } from "@/lib/admin/providerCredentialPresence";

// Ensure Node.js runtime (Firebase Admin, used by the guard, requires Node.js)
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const access = await requirePrivilegedAccess(request, "SYSTEM_ADMIN", { route: "GET /api/admin/keys" });
  if (!access.ok) return privilegedDenialResponse(access);
  // The grant (route, tier, actor uid) is logged by the guard itself.

  return NextResponse.json(
    { status: providerCredentialPresence(), source: "deployment_environment", verified: false },
    { headers: { "Cache-Control": "no-store" } },
  );
}
