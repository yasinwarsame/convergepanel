/**
 * G-15: the panel provider inventory and the parser for the GET /api/admin/keys presence response.
 *
 * CLIENT-SAFE by construction: this module has NO imports (no env, no connector code, no Firebase), so the admin
 * pages can use it without pulling server-only modules into a client bundle. The server presence module
 * (`providerCredentialPresence.ts`, server-only) takes its provider list from here, so the list exists once. Tests
 * pin it to CONNECTOR_MAP (`keysProviderInventory.spec.ts`).
 *
 * Three states, never collapsed:
 * - "present": the server reported `configured: true` (presence only, NOT proof the key is valid);
 * - "absent":  the server reported `configured: false`;
 * - "unknown": the server said nothing usable about this provider (missing entry, non-boolean, malformed).
 * "absent" is only ever shown when the server explicitly reported it.
 */

/** The CONNECTOR_MAP providers (lib/connectors/index.ts), in display order. */
export const PANEL_PROVIDERS = ["chatgpt", "claude", "grok", "perplexity", "gemini"] as const;
export type PanelProvider = (typeof PANEL_PROVIDERS)[number];

export const PANEL_PROVIDER_LABELS: Readonly<Record<PanelProvider, string>> = Object.freeze({
  chatgpt: "OpenAI (ChatGPT)",
  claude: "Anthropic (Claude)",
  grok: "xAI (Grok)",
  perplexity: "Perplexity",
  gemini: "Google (Gemini)",
});

export type ProviderKeyState = "present" | "absent" | "unknown";

export type ProviderKeyStatus = {
  states: Record<PanelProvider, ProviderKeyState>;
  present: number;
  absent: number;
  unknown: number;
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/**
 * Parse a GET /api/admin/keys response body. Returns null (status UNAVAILABLE) unless the body is a plain object whose
 * `status` is a plain object reporting a boolean `configured` for at least one known provider. A provider without a
 * well-formed entry is "unknown". Only own properties are read; unexpected providers and any other field (value,
 * mask, prefix...) are ignored.
 */
export function parseProviderKeyStatus(body: unknown): ProviderKeyStatus | null {
  if (!isPlainObject(body)) return null;
  const status = body.status;
  if (!isPlainObject(status)) return null;
  const states = {} as Record<PanelProvider, ProviderKeyState>;
  let present = 0;
  let absent = 0;
  let unknown = 0;
  for (const id of PANEL_PROVIDERS) {
    const entry = Object.prototype.hasOwnProperty.call(status, id) ? status[id] : undefined;
    const configured = isPlainObject(entry) ? entry.configured : undefined;
    if (configured === true) {
      states[id] = "present";
      present++;
    } else if (configured === false) {
      states[id] = "absent";
      absent++;
    } else {
      states[id] = "unknown";
      unknown++;
    }
  }
  if (unknown === PANEL_PROVIDERS.length) return null;
  return { states, present, absent, unknown };
}
