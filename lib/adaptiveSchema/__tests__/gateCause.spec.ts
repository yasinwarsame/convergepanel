/**
 * Quality INC-2 (GC-1) — the stored gate cause.
 *
 * Proves:
 *   1. GC-1.1 (NC on main 4570b783: `cause` is undefined there): deterministic boundary fixtures for every cause —
 *      exact thresholds, just above / below, malformed and missing inputs, simultaneous causes, the factual_lookup cap,
 *      and the run-2a1fadbc synthetic shape (0.285 certainty, 0 splits → certainty_below_caution).
 *   2. GC-1.2 (property): over 10,000 seeded random inputs the decision — status, runCertainty, loadBearingSplitCount,
 *      loadBearingClaims — is identical to a FROZEN COPY of the pre-INC-2 function (below, verbatim from gate.ts at
 *      4570b783). The recorded cause also equals an independent, test-side classification of the same inputs.
 *   3. U-1 pin: GATE_THRESHOLDS unchanged.
 *   4. Legacy: a stored gate without a cause stays without one through parse and reload; storedGateCause returns null
 *      (never a reconstructed explanation); an unknown stored cause is null too.
 */

import { computeAdaptiveGate } from "@/lib/adaptiveSchema/gate";
import { storedGateCause, ADAPTIVE_GATE_CAUSES } from "@/lib/adaptiveSchema/gateCause";
import { GATE_THRESHOLDS } from "@/lib/adaptiveSchema/config";
import { claimSalience } from "@/lib/adaptiveSchema/scoring";
import { parsePersistedLegacyAdaptiveOutput } from "@/lib/adaptiveSchema/persistedOutput";
import { adaptPersistedLegacyOutputToPanelPayload } from "@/lib/user/adaptivePersistedOutputAdapter";
import type { AdaptiveGateCause, AdaptiveGateResult, AlignedClaim, AlignedClaimStatus, QueryType } from "@/lib/adaptiveSchema/types";

// ─── Frozen oracle: computeAdaptiveGate exactly as at origin/main 4570b783 (gate.ts blob 8fdea180). Never edit. ──────
function frozenComputeAdaptiveGate(rows: AlignedClaim[], runCertainty: number, schemaId: QueryType) {
  const loadBearingClaims = [...rows].sort((a, b) => claimSalience(b) - claimSalience(a)).slice(0, GATE_THRESHOLDS.loadBearingTopN);
  const loadBearingSplitCount = loadBearingClaims.filter((c) => c.status === "split").length;
  let status: "pass" | "caution" | "fail";
  if (loadBearingSplitCount >= 2 || runCertainty < GATE_THRESHOLDS.cautionMin) {
    status = "fail";
  } else if (runCertainty >= GATE_THRESHOLDS.passMin && loadBearingSplitCount === 0) {
    status = "pass";
  } else {
    status = "caution";
  }
  if (schemaId === "factual_lookup" && status === "pass" && rows.some((r) => r.status === "split")) {
    status = "caution";
  }
  return { status, runCertainty, loadBearingSplitCount, loadBearingClaims };
}

/** Independent, test-side statement of which conditions hold (written from the rule's documentation, not from gate.ts). */
function expectedCauses(rows: AlignedClaim[], c: number, schemaId: QueryType): AdaptiveGateCause[] {
  const top = [...rows].sort((a, b) => claimSalience(b) - claimSalience(a)).slice(0, 3);
  const splits = top.filter((r) => r.status === "split").length;
  const below = c < 0.45;
  if (splits >= 2 || below) return [...(splits >= 2 ? (["load_bearing_splits"] as const) : []), ...(below ? (["certainty_below_caution"] as const) : [])];
  if (c >= 0.7 && splits === 0) {
    return schemaId === "factual_lookup" && rows.some((r) => r.status === "split") ? ["factual_lookup_split_cap"] : ["pass"];
  }
  const out: AdaptiveGateCause[] = [];
  if (c >= 0.45 && c < 0.7) out.push("certainty_in_caution_band");
  if (splits === 1) out.push("single_split_caution");
  return out.length ? out : ["certainty_not_comparable"];
}

function row(id: string, status: AlignedClaimStatus, modelCount: number): AlignedClaim {
  return {
    id,
    claimText: id,
    cells: Array.from({ length: modelCount }, (_, i) => ({ modelId: `m${i}` as any, stance: "agrees", rawStance: "asserts", confidence: "settled", excerpt: "x" }) as any),
    agreementScore: status === "split" ? 0 : 1,
    certaintyScore: status === "split" ? 0.2 : 0.9,
    status,
  };
}

const decision = (g: AdaptiveGateResult) => ({ status: g.status, runCertainty: g.runCertainty, loadBearingSplitCount: g.loadBearingSplitCount, loadBearingClaims: g.loadBearingClaims });

describe("INC-2 U-1 pin", () => {
  it("GATE_THRESHOLDS are unchanged", () => {
    expect(GATE_THRESHOLDS).toEqual({ passMin: 0.7, cautionMin: 0.45, loadBearingTopN: 3 });
  });
});

describe("INC-2 GC-1.1 deterministic boundary fixtures", () => {
  const consensus3 = [row("a", "consensus", 5), row("b", "consensus", 4), row("c", "majority", 3)];
  const oneSplit = [row("a", "split", 5), row("b", "consensus", 4), row("c", "consensus", 3)];
  const twoSplits = [row("a", "split", 5), row("b", "split", 4), row("c", "consensus", 3)];
  const EPS = 1e-9;

  it.each<[string, AlignedClaim[], number, QueryType, "pass" | "caution" | "fail", AdaptiveGateCause[]]>([
    ["run-2a1fadbc synthetic: 0.285, 0 splits", consensus3, 0.285, "forecast_speculative", "fail", ["certainty_below_caution"]],
    ["exactly cautionMin, 0 splits", consensus3, 0.45, "generic", "caution", ["certainty_in_caution_band"]],
    ["just below cautionMin", consensus3, 0.45 - EPS, "generic", "fail", ["certainty_below_caution"]],
    ["just above cautionMin", consensus3, 0.45 + EPS, "generic", "caution", ["certainty_in_caution_band"]],
    ["exactly passMin, 0 splits", consensus3, 0.7, "generic", "pass", ["pass"]],
    ["just below passMin", consensus3, 0.7 - EPS, "generic", "caution", ["certainty_in_caution_band"]],
    ["just above passMin", consensus3, 0.7 + EPS, "generic", "pass", ["pass"]],
    ["one split at high certainty", oneSplit, 0.9, "generic", "caution", ["single_split_caution"]],
    ["one split at exactly passMin", oneSplit, 0.7, "generic", "caution", ["single_split_caution"]],
    ["one split in the caution band: both causes", oneSplit, 0.5, "generic", "caution", ["certainty_in_caution_band", "single_split_caution"]],
    ["one split below cautionMin", oneSplit, 0.44, "generic", "fail", ["certainty_below_caution"]],
    ["two splits at high certainty", twoSplits, 0.9, "generic", "fail", ["load_bearing_splits"]],
    ["two splits AND below cautionMin: both, splits first", twoSplits, 0.3, "generic", "fail", ["load_bearing_splits", "certainty_below_caution"]],
    ["factual_lookup cap: split outside the top 3", [...consensus3, row("d", "split", 1)], 0.9, "factual_lookup", "caution", ["factual_lookup_split_cap"]],
    ["factual_lookup without a split passes", consensus3, 0.9, "factual_lookup", "pass", ["pass"]],
    ["factual_lookup fail is not re-labelled by the cap", twoSplits, 0.9, "factual_lookup", "fail", ["load_bearing_splits"]],
    ["non-factual schema: split outside top 3 does not cap", [...consensus3, row("d", "split", 1)], 0.9, "generic", "pass", ["pass"]],
    ["empty rows, certainty 0 (computeRunCertainty's empty value)", [], 0, "generic", "fail", ["certainty_below_caution"]],
    ["malformed: NaN certainty", consensus3, Number.NaN, "generic", "caution", ["certainty_not_comparable"]],
    ["malformed: missing certainty", consensus3, undefined as unknown as number, "generic", "caution", ["certainty_not_comparable"]],
    ["malformed: NaN certainty with one split", oneSplit, Number.NaN, "generic", "caution", ["single_split_caution"]],
    ["malformed: +Infinity certainty", consensus3, Number.POSITIVE_INFINITY, "generic", "pass", ["pass"]],
    ["malformed: -Infinity certainty", consensus3, Number.NEGATIVE_INFINITY, "generic", "fail", ["certainty_below_caution"]],
    ["malformed: negative certainty", consensus3, -0.2, "generic", "fail", ["certainty_below_caution"]],
    ["malformed: certainty above 1", consensus3, 1.4, "generic", "pass", ["pass"]],
  ])("%s", (_name, rows, certainty, schemaId, status, causes) => {
    const g = computeAdaptiveGate(rows, certainty, schemaId);
    expect(g.status).toBe(status);
    expect(g.causes).toEqual(causes);
    expect(g.cause).toBe(causes[0]);
    expect(decision(g)).toEqual(frozenComputeAdaptiveGate(rows, certainty, schemaId));
    expect(expectedCauses(rows, certainty, schemaId)).toEqual(causes);
  });

  it("every cause in the vocabulary is reachable by a fixture above (no dead value)", () => {
    expect([...ADAPTIVE_GATE_CAUSES].sort()).toEqual(
      ["certainty_below_caution", "load_bearing_splits", "pass", "certainty_in_caution_band", "single_split_caution", "certainty_not_comparable", "factual_lookup_split_cap"].sort()
    );
  });
});

/** mulberry32 — a small, deterministic, seedable PRNG (no Math.random). */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STATUSES: AlignedClaimStatus[] = ["consensus", "majority", "split", "single_source", "limited_coverage"] as AlignedClaimStatus[];
const SCHEMAS: QueryType[] = ["generic", "factual_lookup", "forecast_speculative", "medical_health", "procedural"];
/** Recorded on quality/inc-2-gate-cause (seed 0x290c1, 10,000 inputs); equal to the frozen oracle's own distribution. */
const RECORDED_STATUS_COUNTS: Record<string, number> = { caution: 3318, fail: 4496, pass: 2186 };
const SPECIAL_CERTAINTIES = [0, 1, 0.45, 0.7, 0.45 - 1e-12, 0.45 + 1e-12, 0.7 - 1e-12, 0.7 + 1e-12, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.1, 1.1];

interface PropertyInput {
  rows: AlignedClaim[];
  certainty: number;
  schemaId: QueryType;
}

/** The 10,000 property inputs, generated from a fixed seed (same sequence on every engine). */
function propertyInputs(seed: number, count: number): PropertyInput[] {
  const rand = mulberry32(seed);
  const out: PropertyInput[] = [];
  for (let i = 0; i < count; i++) {
    const n = Math.floor(rand() * 7);
    const rows: AlignedClaim[] = Array.from({ length: n }, (_, k) => row(`r${i}-${k}`, STATUSES[Math.floor(rand() * STATUSES.length)], Math.floor(rand() * 6)));
    const certainty = rand() < 0.3 ? SPECIAL_CERTAINTIES[Math.floor(rand() * SPECIAL_CERTAINTIES.length)] : rand() * 1.2 - 0.1;
    const schemaId = SCHEMAS[Math.floor(rand() * SCHEMAS.length)];
    out.push({ rows, certainty, schemaId });
  }
  return out;
}

const SEED = 0x290c1;

describe("INC-2 GC-1.2 property: status identical to the frozen pre-INC-2 function on 10,000 seeded inputs", () => {
  const inputs = propertyInputs(SEED, 10_000);

  it("10,000 inputs: decision identical; recorded cause = independent classification; inputs not mutated", () => {
    const causeCounts = new Map<string, number>();
    const statusCounts: Record<string, number> = { caution: 0, fail: 0, pass: 0 };
    let mismatches = 0;
    for (const { rows, certainty, schemaId } of inputs) {
      const snapshot = JSON.stringify(rows);
      const got = computeAdaptiveGate(rows, certainty, schemaId);
      const old = frozenComputeAdaptiveGate(rows, certainty, schemaId);
      const exp = expectedCauses(rows, certainty, schemaId);
      const same =
        JSON.stringify(decision(got)) === JSON.stringify(old) &&
        Object.is(got.runCertainty, old.runCertainty) &&
        got.loadBearingClaims.every((r, k) => r === old.loadBearingClaims[k]) &&
        JSON.stringify(got.causes) === JSON.stringify(exp) &&
        got.cause === exp[0] &&
        JSON.stringify(rows) === snapshot;
      if (!same) mismatches += 1;
      for (const c of got.causes ?? []) causeCounts.set(c, (causeCounts.get(c) ?? 0) + 1);
      statusCounts[got.status] += 1;
    }
    expect(inputs.length).toBe(10_000);
    expect(mismatches).toBe(0);
    // Non-vacuity: every status and every cause occurs in the sample.
    for (const s of ["caution", "fail", "pass"]) expect([s, statusCounts[s] > 0]).toEqual([s, true]);
    for (const c of ADAPTIVE_GATE_CAUSES) expect([c, (causeCounts.get(c) ?? 0) > 0]).toEqual([c, true]);
    // Determinism: the seeded sample's status distribution is fixed (recorded on this branch; Node, no Math.random).
    expect(statusCounts).toEqual(RECORDED_STATUS_COUNTS);
  });

  it("control: the same comparison detects a changed rule (a mutant oracle with cautionMin 0.46 mismatches)", () => {
    let differing = 0;
    for (const { rows, certainty, schemaId } of inputs) {
      const old = frozenComputeAdaptiveGate(rows, certainty, schemaId);
      const mutant = old.status === "caution" && certainty < 0.46 && certainty >= 0.45 ? "fail" : old.status;
      if (computeAdaptiveGate(rows, certainty, schemaId).status !== mutant) differing += 1;
    }
    expect(differing).toBeGreaterThan(0);
  });
});

describe("INC-2 legacy records: an absent cause stays absent", () => {
  function legacyRecord(gate: Record<string, unknown>) {
    return {
      version: 1,
      schemaId: "forecast_speculative",
      classification: { queryType: "forecast_speculative" },
      generatedAt: "2026-10-01T12:00:00.000Z",
      results: [],
      alignedClaims: [row("a", "single_source", 1)],
      gate,
      synthesisReport: { unifiedAnswer: "Stored." },
    };
  }

  it("a pre-INC-2 gate (no cause) parses and reloads with no cause key and storedGateCause null", () => {
    const gate = { status: "fail", runCertainty: 0.285, loadBearingSplitCount: 0, loadBearingClaims: [] };
    const parsed = parsePersistedLegacyAdaptiveOutput(legacyRecord(gate));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect("cause" in parsed.output.gate!).toBe(false);
    expect("causes" in parsed.output.gate!).toBe(false);
    const payload = adaptPersistedLegacyOutputToPanelPayload(parsed.output);
    expect(payload.gate).toBe(parsed.output.gate);
    expect("cause" in payload.gate!).toBe(false);
    // The stored numbers would classify as certainty_below_caution — but the reader never reconstructs it.
    expect(storedGateCause(payload.gate)).toBeNull();
  });

  it("a stored cause is read back exactly; unknown or inconsistent stored causes are null, never mapped", () => {
    expect(storedGateCause({ status: "fail", cause: "certainty_below_caution", causes: ["certainty_below_caution"] })).toEqual({
      primary: "certainty_below_caution",
      all: ["certainty_below_caution"],
    });
    expect(storedGateCause({ cause: "load_bearing_splits", causes: ["load_bearing_splits", "certainty_below_caution"] })?.all).toEqual([
      "load_bearing_splits",
      "certainty_below_caution",
    ]);
    expect(storedGateCause({ cause: "thresholds_lenient", causes: ["thresholds_lenient"] })).toBeNull();
    expect(storedGateCause({ cause: "pass" })).toBeNull();
    expect(storedGateCause({ cause: "pass", causes: ["certainty_below_caution", "pass"] })).toBeNull();
    expect(storedGateCause({ cause: "pass", causes: [] })).toBeNull();
    expect(storedGateCause(null)).toBeNull();
    expect(storedGateCause(undefined)).toBeNull();
    expect(storedGateCause([])).toBeNull();
  });

  it("a freshly computed gate round-trips through storedGateCause", () => {
    const g = computeAdaptiveGate([row("a", "split", 5), row("b", "split", 4)], 0.3, "generic");
    expect(storedGateCause(JSON.parse(JSON.stringify(g)))).toEqual({ primary: "load_bearing_splits", all: ["load_bearing_splits", "certainty_below_caution"] });
  });
});
