/**
 * Request IDs for the API platform (proposed in draft #325 Addendum 1 §3, not ratified; PRD §9.3 `X-Request-Id`).
 * Always server-generated. A client-supplied `X-Request-Id` is never used as the request ID; it is
 * echoed back only as `client_request_id`, and only when it matches a conservative pattern.
 */
import { randomBase62 } from "@/lib/apiPlatform/ids";

export const newRequestId = (): string => `req_${randomBase62(24)}`;

const SERVER_REQUEST_ID = /^req_[0-9A-Za-z]{24}$/;

/** True iff `id` has the exact shape newRequestId produces (safe as an `X-Request-Id` header value and in a body). */
export const isServerRequestId = (id: unknown): id is string => typeof id === "string" && SERVER_REQUEST_ID.test(id);

const CLIENT_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** The client's own correlation ID, or null when absent or not safe to echo. */
export function clientRequestId(headers: Headers): string | null {
  const raw = headers.get("x-request-id");
  return raw !== null && CLIENT_REQUEST_ID.test(raw) ? raw : null;
}
