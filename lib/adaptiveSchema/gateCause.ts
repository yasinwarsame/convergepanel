/**
 * Quality INC-2 (GC-1) — the read-side contract for a stored gate cause.
 *
 * The cause is recorded once, at execution time, by computeAdaptiveGate (gate.ts). This module only READS it from a
 * stored gate. It never derives a cause from the stored status, certainty or split count: a gate persisted before
 * INC-2 has no cause, and for it this returns null — "cause not recorded" — so no explanation is ever presented as fact
 * for a legacy record (constraint B). A stored value outside the known vocabulary is also null (unrecognized), never
 * mapped to the nearest known cause.
 *
 * Client-safe (no "server-only"): the presentation increment (INC-13) reads it from components.
 */

import type { AdaptiveGateCause } from "./types";

export const ADAPTIVE_GATE_CAUSES: readonly AdaptiveGateCause[] = [
  "certainty_below_caution",
  "load_bearing_splits",
  "pass",
  "certainty_in_caution_band",
  "single_split_caution",
  "certainty_not_comparable",
  "factual_lookup_split_cap",
] as const;

const KNOWN = new Set<string>(ADAPTIVE_GATE_CAUSES);

export interface StoredGateCause {
  primary: AdaptiveGateCause;
  all: AdaptiveGateCause[];
}

/**
 * The stored cause of a persisted gate, or null when none was recorded (legacy) or what was stored is not a valid
 * cause record. Pure; never mutates `gate`.
 */
export function storedGateCause(gate: unknown): StoredGateCause | null {
  if (!gate || typeof gate !== "object" || Array.isArray(gate)) return null;
  const g = gate as { cause?: unknown; causes?: unknown };
  if (typeof g.cause !== "string" || !KNOWN.has(g.cause)) return null;
  const all = Array.isArray(g.causes) && g.causes.length > 0 && g.causes.every((c) => typeof c === "string" && KNOWN.has(c)) ? (g.causes as AdaptiveGateCause[]) : null;
  // The recorded invariant: the primary cause is the first of all causes. A record breaking it is not trusted.
  if (!all || all[0] !== g.cause) return null;
  return { primary: g.cause as AdaptiveGateCause, all: [...all] };
}
