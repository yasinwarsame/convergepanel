/**
 * G-15: which panel providers have an API key PRESENT in this deployment's environment.
 *
 * Presence only. A present value is not proof that the provider credential is valid, unexpired or authorised: the
 * report says "configured", never "working". No value, prefix, suffix, length or mask is ever derived or returned.
 *
 * Provider keys live only in the deployment environment (lib/env.ts). There is no runtime store: the former
 * `appConfig/modelKeys` Firestore document was written by the retired POST /api/admin/keys and was never read by any
 * connector (R8 finding), so it is not consulted here.
 */
import "server-only";
import { ANTHROPIC_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY, PERPLEXITY_API_KEY, XAI_API_KEY } from "@/lib/env";
import { PANEL_PROVIDERS, type PanelProvider } from "@/lib/admin/providerKeyStatus";

/** The provider list is defined once, in the client-safe `providerKeyStatus.ts`; re-exported for server callers. */
export { PANEL_PROVIDERS };
export type { PanelProvider };

/** Record<PanelProvider, …>: the object literal below must name every provider exactly (the compiler enforces it). */
export type ProviderCredentialPresence = Record<PanelProvider, { configured: boolean }>;

const present = (v: unknown): boolean => typeof v === "string" && v.trim().length > 0;

/** Booleans only, one per provider. */
export function providerCredentialPresence(): ProviderCredentialPresence {
  return {
    chatgpt: { configured: present(OPENAI_API_KEY) },
    claude: { configured: present(ANTHROPIC_API_KEY) },
    grok: { configured: present(XAI_API_KEY) },
    perplexity: { configured: present(PERPLEXITY_API_KEY) },
    gemini: { configured: present(GEMINI_API_KEY) },
  };
}
