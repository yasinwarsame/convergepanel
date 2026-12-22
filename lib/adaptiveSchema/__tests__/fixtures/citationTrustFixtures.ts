/**
 * Quality INC-3 — synthetic trust-state fixtures (constraint A: invented content, no model output). One fixture per
 * citation state the owner listed: (a) no applicable citation field, (b) applicable fields missing citations,
 * (c) weak citations, (d) supported — plus partial applicability and an all-failed panel.
 */
import { SCHEMA_REGISTRY } from "@/lib/adaptiveSchema/schemaRegistry";
import type { AdaptiveModelResult, AlignedClaim, QueryType } from "@/lib/adaptiveSchema/types";

export interface TrustFixture {
  name: string;
  schemaId: QueryType;
  results: AdaptiveModelResult[];
  rows: AlignedClaim[];
  /** The state every parsed model must have under citation_not_applicable_v1. */
  expectedStates: string[];
  /** The overall groundingLevel under citation_not_applicable_v1. */
  expectedGrounding: "strong" | "moderate" | "weak" | "unscored";
}

const ok = (modelId: string, schemaId: QueryType, data: Record<string, unknown>): AdaptiveModelResult =>
  ({ modelId, schemaId, ok: true, data }) as unknown as AdaptiveModelResult;
const failed = (modelId: string, schemaId: QueryType): AdaptiveModelResult =>
  ({ modelId, schemaId, ok: false, parseError: "synthetic parse failure" }) as unknown as AdaptiveModelResult;

const metric = (label: string, source: string | null) => ({ label, value: 10, unit: "%", asOf: "2026", ...(source === null ? {} : { source }) });
const forecastData = (label: string) => ({ summary: "Synthetic outlook.", scenarios: [{ label, probability: 0.5, narrative: "Synthetic.", leadingIndicators: [] }], baseRates: [], keyUncertainties: [] });

export const TRUST_FIXTURES: TrustFixture[] = [
  {
    name: "(a) forecast_speculative — schema has no sourceable field",
    schemaId: "forecast_speculative",
    results: [ok("chatgpt", "forecast_speculative", forecastData("Base")), ok("claude", "forecast_speculative", forecastData("Central")), ok("grok", "forecast_speculative", forecastData("Steady"))],
    rows: [],
    expectedStates: ["not_applicable", "not_applicable", "not_applicable"],
    expectedGrounding: "unscored",
  },
  {
    name: "(a) procedural — schema has no sourceable field",
    schemaId: "procedural",
    results: [ok("chatgpt", "procedural", { goal: "g", prerequisites: [], steps: [{ order: 1, action: "a" }], commonFailures: [] }), ok("claude", "procedural", { goal: "g", prerequisites: [], steps: [{ order: 1, action: "b" }], commonFailures: [] })],
    rows: [],
    expectedStates: ["not_applicable", "not_applicable"],
    expectedGrounding: "unscored",
  },
  {
    name: "(a) medical_health — schema has no sourceable field (citation weight 0.45)",
    schemaId: "medical_health",
    results: [ok("chatgpt", "medical_health", { summary: "s" }), ok("claude", "medical_health", { summary: "t" })],
    rows: [],
    expectedStates: ["not_applicable", "not_applicable"],
    expectedGrounding: "unscored",
  },
  {
    name: "(d) financial_valuation — every metric names a source (FA-2.3)",
    schemaId: "financial_valuation",
    results: [
      ok("chatgpt", "financial_valuation", { thesis: "x", metrics: [metric("P/E", "10-K"), metric("EV/EBITDA", "10-Q"), metric("Margin", "Annual report")] }),
      ok("claude", "financial_valuation", { thesis: "y", metrics: [metric("P/E", "10-K"), metric("EV/EBITDA", "10-Q"), metric("Margin", "Annual report")] }),
    ],
    rows: [],
    expectedStates: ["supported", "supported"],
    expectedGrounding: "strong",
  },
  {
    name: "(c) financial_valuation — weak: some metrics name a source",
    schemaId: "financial_valuation",
    results: [
      ok("chatgpt", "financial_valuation", { thesis: "x", metrics: [metric("P/E", "10-K"), metric("Margin", "unknown"), metric("Growth", null), metric("Debt", "n/a")] }),
      ok("claude", "financial_valuation", { thesis: "y", metrics: [metric("P/E", "none"), metric("Margin", "10-K")] }),
    ],
    rows: [],
    expectedStates: ["weak", "weak"],
    expectedGrounding: "strong",
  },
  {
    name: "(b) financial_valuation — applicable fields, no source named",
    schemaId: "financial_valuation",
    results: [
      ok("chatgpt", "financial_valuation", { thesis: "x", metrics: [metric("P/E", null), metric("Margin", "unknown")] }),
      ok("claude", "financial_valuation", { thesis: "y", metrics: [metric("P/E", "")] }),
    ],
    rows: [],
    expectedStates: ["missing", "missing"],
    expectedGrounding: "strong",
  },
  {
    name: "partial applicability — one financial response returned no metric",
    schemaId: "financial_valuation",
    results: [ok("chatgpt", "financial_valuation", { thesis: "x", metrics: [metric("P/E", "10-K")] }), ok("claude", "financial_valuation", { thesis: "y", metrics: [] })],
    rows: [],
    expectedStates: ["supported", "not_applicable"],
    expectedGrounding: "unscored",
  },
  {
    name: "(d) factual_lookup — answer with a source (FA-2.4)",
    schemaId: "factual_lookup",
    results: [ok("chatgpt", "factual_lookup", { answer: "Nairobi", source: "Atlas" }), ok("claude", "factual_lookup", { answer: "Nairobi", source: "Gazetteer" })],
    rows: [],
    expectedStates: ["supported", "supported"],
    expectedGrounding: "strong",
  },
  {
    name: "(b) factual_lookup — answer without a source",
    schemaId: "factual_lookup",
    results: [ok("chatgpt", "factual_lookup", { answer: "Nairobi", source: "unknown" }), ok("claude", "factual_lookup", { answer: "Nairobi" })],
    rows: [],
    expectedStates: ["missing", "missing"],
    expectedGrounding: "moderate",
  },
  {
    name: "all responses failed to parse",
    schemaId: "forecast_speculative",
    results: [failed("chatgpt", "forecast_speculative"), failed("claude", "forecast_speculative")],
    rows: [],
    expectedStates: ["not_evaluated", "not_evaluated"],
    expectedGrounding: "weak",
  },
];

export const schemaOf = (id: QueryType) => (SCHEMA_REGISTRY as Record<string, any>)[id];
