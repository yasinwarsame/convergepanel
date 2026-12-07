/**
 * REHEARSAL / EXPERIMENTAL — not approved implementation (evidence file 116 item C, PROPOSED).
 *
 * ModelCatalogV1: a static, compile-time, versioned list of the model identifiers the web panel uses.
 * It states NOTHING about provider availability, cost, routing or selection limits.
 * Exhaustive over `ModelId` (lib/types.ts): adding or removing a ModelId is a compile error here.
 */
import type { ModelId } from "@/lib/types";

export const MODEL_CATALOG_VERSION = "1" as const;

export const MODEL_CATALOG_NOTICE =
  "Identifiers of models used by the ConvergePanel panel. This catalog does not indicate current provider availability or that any model can be requested through the API." as const;

const DISPLAY_NAMES = {
  chatgpt: "ChatGPT",
  claude: "Claude",
  gemini: "Gemini",
  grok: "Grok",
  perplexity: "Perplexity",
} as const satisfies Record<ModelId, string>;

export interface ModelCatalogEntryV1 {
  readonly id: ModelId;
  readonly display_name: string;
}

export interface ModelCatalogV1 {
  readonly object: "model_catalog";
  readonly catalog_version: typeof MODEL_CATALOG_VERSION;
  readonly notice: typeof MODEL_CATALOG_NOTICE;
  readonly models: readonly ModelCatalogEntryV1[];
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object") {
    for (const v of Object.values(o as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

export const MODEL_CATALOG_V1: ModelCatalogV1 = deepFreeze({
  object: "model_catalog",
  catalog_version: MODEL_CATALOG_VERSION,
  notice: MODEL_CATALOG_NOTICE,
  models: (Object.keys(DISPLAY_NAMES) as ModelId[])
    .sort()
    .map((id) => ({ id, display_name: DISPLAY_NAMES[id] })),
});

/** The exact response body, serialized once (no per-request data). */
export const MODEL_CATALOG_V1_JSON: string = JSON.stringify(MODEL_CATALOG_V1);
