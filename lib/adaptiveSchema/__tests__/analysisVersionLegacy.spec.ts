/**
 * Quality INC-1 — analysisVersion stamp + legacy-record fixture suite (constraint B).
 *
 * Proves:
 *   1. classifyAnalysisVersion labels legacy (absent), current, unsupported-future and unrecognized stamps, never
 *      inventing a version for an unstamped record and never mutating the record.
 *   2. New runs carry the stamp on both persisted envelopes (legacy-family `legacyAdaptiveOutput`, Milestone-2
 *      `adaptiveOutput`). NC: on main 4570b783 the field is absent, so these assertions fail there.
 *   3. A legacy record (no stamp) round-trips parse → read adapter → export snapshot unchanged: no key is added, no
 *      value is changed, and its export snapshot is byte-identical to that of the same record carrying a stamp (the
 *      export layer neither reads nor emits the stamp — see INC-1-RESULT.md, "export carries no stamp").
 *   4. A FUTURE-version record (analysisVersion 99) is read as stored, flagged unsupported_future, never rebuilt.
 *   5. No analysis builder runs on any read path: behaviourally (every builder module replaced by a spy that records
 *      calls, then the read path is exercised on stored legacy/current/future records) and statically (the transitive
 *      import closure of the read-path entry modules contains no builder module).
 *
 * Builder names verified in code at 4570b783: buildEvidenceReviewResult (evidenceReviewAlignment.ts), alignScenarios /
 * alignMetrics / alignSteps / alignScalarField (fieldAlignment.ts), alignClaims (alignment.ts), scoreAgreement
 * (agreementComparators.ts), applyConsensusIntegrity (consensusIntegrity.ts), scoreClaimCertainty / computeRunCertainty
 * (scoring.ts), computeAdaptiveGate (gate.ts), buildAdaptiveSynthesisReport (synthesisReport.ts),
 * buildAdaptiveTrustSummary (trustSummary.ts — the brief's "computeTrustSummary" does not exist under that name),
 * finalizeAdaptiveRun (orchestrate.ts).
 */

import { readFileSync, existsSync, statSync } from "fs";
import { join, resolve as resolvePath, dirname, relative } from "path";

const builderCalls: string[] = [];
function spyModule(modulePath: string, names: string[]) {
  const actual = jest.requireActual(modulePath);
  const wrapped: Record<string, unknown> = { ...actual };
  for (const name of names) {
    const fn = actual[name];
    if (typeof fn !== "function") throw new Error(`builder ${name} not found in ${modulePath}`);
    wrapped[name] = (...args: unknown[]) => {
      builderCalls.push(name);
      return fn(...args);
    };
  }
  return wrapped;
}

jest.mock("@/lib/adaptiveSchema/evidenceReviewAlignment", () => spyModule("@/lib/adaptiveSchema/evidenceReviewAlignment", ["buildEvidenceReviewResult"]));
jest.mock("@/lib/adaptiveSchema/fieldAlignment", () =>
  spyModule("@/lib/adaptiveSchema/fieldAlignment", ["alignScenarios", "alignMetrics", "alignSteps", "alignScalarField"])
);
jest.mock("@/lib/adaptiveSchema/alignment", () => spyModule("@/lib/adaptiveSchema/alignment", ["alignClaims"]));
jest.mock("@/lib/adaptiveSchema/agreementComparators", () => spyModule("@/lib/adaptiveSchema/agreementComparators", ["scoreAgreement"]));
jest.mock("@/lib/adaptiveSchema/consensusIntegrity", () => spyModule("@/lib/adaptiveSchema/consensusIntegrity", ["applyConsensusIntegrity"]));
jest.mock("@/lib/adaptiveSchema/scoring", () => spyModule("@/lib/adaptiveSchema/scoring", ["scoreClaimCertainty", "computeRunCertainty"]));
jest.mock("@/lib/adaptiveSchema/gate", () => spyModule("@/lib/adaptiveSchema/gate", ["computeAdaptiveGate"]));
jest.mock("@/lib/adaptiveSchema/synthesisReport", () => spyModule("@/lib/adaptiveSchema/synthesisReport", ["buildAdaptiveSynthesisReport"]));
jest.mock("@/lib/adaptiveSchema/trustSummary", () => spyModule("@/lib/adaptiveSchema/trustSummary", ["buildAdaptiveTrustSummary"]));

import { classifyAnalysisVersion, CURRENT_ANALYSIS_VERSION } from "@/lib/adaptiveSchema/analysisVersion";
import { parsePersistedAdaptiveOutput, parsePersistedLegacyAdaptiveOutput } from "@/lib/adaptiveSchema/persistedOutput";
import { adaptPersistedLegacyOutputToPanelPayload, adaptPersistedOutputToPanelPayload } from "@/lib/user/adaptivePersistedOutputAdapter";
import { buildExportSnapshot } from "@/lib/adaptiveSchema/exportSnapshot";
import { deriveConsensusLevel, deriveSourceGrounding } from "@/lib/adaptiveSchema/reportSummary";

const ROOT = resolvePath(__dirname, "../../..");

function classification(queryType: string) {
  return {
    queryType,
    domain: "test",
    answerShape: "freeform",
    quantExpected: false,
    timeSensitivity: "low",
    userIntent: "learn",
    confidence: 0.9,
    riskLevel: "professional",
    evidenceRequirement: "medium",
    freshness: "timeless",
    inputType: "text",
    verificationMethod: "cross_model_consistency",
    requestedCount: null,
    requiresClarification: false,
    rationale: "synthetic fixture",
  } as any;
}

/** Synthetic legacy-family record (forecast_speculative) as persisted before INC-1: no analysisVersion key at all. */
function legacyFamilyRecord(): Record<string, unknown> {
  const row = {
    id: "scenario-base",
    text: "Base scenario",
    status: "consensus",
    agreementScore: 0.9,
    certainty: 0.74,
    cells: [
      { modelId: "chatgpt", stance: "agrees", text: "Base", origin: { kind: "scenario" } },
      { modelId: "claude", stance: "agrees", text: "Base", origin: { kind: "scenario" } },
    ],
  };
  return {
    version: 1,
    schemaId: "forecast_speculative",
    classification: classification("forecast_speculative"),
    generatedAt: "2026-10-01T12:00:00.000Z",
    results: [
      { modelId: "chatgpt", schemaId: "forecast_speculative", ok: true, data: { scenarios: [{ label: "Base", probability: 0.5 }] } },
      { modelId: "claude", schemaId: "forecast_speculative", ok: true, data: { scenarios: [{ label: "Base", probability: 0.55 }] } },
    ],
    alignedClaims: [row],
    gate: { status: "caution", runCertainty: 0.62, loadBearingSplitCount: 0, loadBearingClaims: [row] },
    synthesisReport: { unifiedAnswer: "Stored historical answer text.", executiveSummary: "Stored summary." },
    trustSummary: {
      perModel: [
        { modelId: "chatgpt", claimsContributed: 1, majorityAlignment: 1, citationScore: 1, contradictionCount: 0, parseHealth: "ok", trustScore: 1, capped: false },
        { modelId: "claude", claimsContributed: 1, majorityAlignment: 1, citationScore: 1, contradictionCount: 0, parseHealth: "ok", trustScore: 1, capped: false },
      ],
      overallTrust: 1,
    },
  };
}

/** Synthetic Milestone-2 record (evidence_review) as persisted before INC-1. */
function milestone2Record(): Record<string, unknown> {
  return {
    version: 1,
    schemaId: "evidence_review",
    answerShape: "evidence_review_view",
    classification: classification("evidence_review"),
    meta: {
      schemaVersion: 1,
      queryType: "evidence_review",
      answerShape: "evidence_review_view",
      dataBasis: "mixed",
      freshness: "timeless",
      riskLevel: "professional",
      evidenceQuality: "moderate",
      uncertainties: [],
      blindSpots: [],
      humanReviewNeeded: false,
      sourceBacked: true,
      generatedAt: "2026-10-01T12:00:00.000Z",
    },
    generatedAt: "2026-10-01T12:00:00.000Z",
    result: {
      overallAssessment: "Stored overall assessment.",
      overallStrength: "contested",
      dimensions: [],
      lowConfidenceDimensions: [],
      redFlags: [],
      strengths: [],
      applicabilityCaveats: [],
      recommendedChecks: [],
      sources: ["supplied document"],
      sourceBacked: true,
      totalModels: 2,
    },
  };
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

beforeEach(() => {
  builderCalls.length = 0;
});

describe("INC-1 classifyAnalysisVersion", () => {
  it("an unstamped record is legacy — no version is invented", () => {
    expect(classifyAnalysisVersion(legacyFamilyRecord())).toEqual({ kind: "legacy" });
    expect(classifyAnalysisVersion({ analysisVersion: undefined })).toEqual({ kind: "legacy" });
    expect(classifyAnalysisVersion(null)).toEqual({ kind: "legacy" });
    expect(classifyAnalysisVersion("x")).toEqual({ kind: "legacy" });
    expect(classifyAnalysisVersion([1])).toEqual({ kind: "legacy" });
  });

  it("the current stamp is known and current", () => {
    expect(CURRENT_ANALYSIS_VERSION).toBe(1);
    expect(classifyAnalysisVersion({ analysisVersion: 1 })).toEqual({ kind: "known", version: 1, isCurrent: true });
  });

  it("a newer stamp is unsupported_future (flagged, version kept as stored)", () => {
    expect(classifyAnalysisVersion({ analysisVersion: 2 })).toEqual({ kind: "unsupported_future", version: 2 });
    expect(classifyAnalysisVersion({ analysisVersion: 99 })).toEqual({ kind: "unsupported_future", version: 99 });
  });

  it.each([[0], [-1], [1.5], ["1"], [null], [Number.NaN], [{}]])("a present but malformed stamp (%p) is unrecognized", (v) => {
    expect(classifyAnalysisVersion({ analysisVersion: v })).toEqual({ kind: "unrecognized" });
  });

  it("never mutates the record it classifies", () => {
    const rec = { ...legacyFamilyRecord(), analysisVersion: 99 };
    const before = JSON.stringify(rec);
    classifyAnalysisVersion(rec);
    expect(JSON.stringify(rec)).toBe(before);
    const legacy = legacyFamilyRecord();
    classifyAnalysisVersion(legacy);
    expect("analysisVersion" in legacy).toBe(false);
  });
});

describe("INC-1 legacy, current and future records on the read path (no rebuild)", () => {
  it("legacy-family: an unstamped record parses and adapts with every stored value unchanged and no key added", () => {
    const stored = legacyFamilyRecord();
    const snapshot = clone(stored);
    const parsed = parsePersistedLegacyAdaptiveOutput(stored);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.output).toEqual(snapshot);
    expect("analysisVersion" in parsed.output).toBe(false);
    const payload = adaptPersistedLegacyOutputToPanelPayload(parsed.output);
    // Stored evidence, timestamps and methodology outputs are passed by reference, not recomputed.
    expect(payload.gate).toBe((stored as any).gate);
    expect(payload.trustSummary).toBe((stored as any).trustSummary);
    expect(payload.synthesisReport).toBe((stored as any).synthesisReport);
    expect(payload.alignedClaims).toBe((stored as any).alignedClaims);
    expect(payload.generatedAt).toBe("2026-10-01T12:00:00.000Z");
    expect(stored).toEqual(snapshot);
    expect(builderCalls).toEqual([]);
  });

  it("legacy-family: current and FUTURE stamps are read as stored (never downgraded, never rebuilt) and flagged", () => {
    for (const version of [CURRENT_ANALYSIS_VERSION, 99]) {
      const stored = { ...legacyFamilyRecord(), analysisVersion: version };
      const parsed = parsePersistedLegacyAdaptiveOutput(stored);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.output).toEqual(clone(stored));
      expect((parsed.output as any).analysisVersion).toBe(version);
      expect(classifyAnalysisVersion(parsed.output).kind).toBe(version === 99 ? "unsupported_future" : "known");
      const payload = adaptPersistedLegacyOutputToPanelPayload(parsed.output);
      expect(payload.gate).toBe((stored as any).gate);
      expect(payload.gate!.status).toBe("caution");
    }
    expect(builderCalls).toEqual([]);
  });

  it("Milestone-2: legacy, current and future records parse with stored values unchanged", () => {
    for (const version of [undefined, CURRENT_ANALYSIS_VERSION, 99]) {
      const stored = version === undefined ? milestone2Record() : { ...milestone2Record(), analysisVersion: version };
      const parsed = parsePersistedAdaptiveOutput(stored);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.output).toEqual(clone(stored));
      expect("analysisVersion" in parsed.output).toBe(version !== undefined);
      const payload = adaptPersistedOutputToPanelPayload(parsed.output) as any;
      expect(payload.evidenceReview ?? payload.result ?? payload).toBeDefined();
    }
    expect(builderCalls).toEqual([]);
  });

  it("export snapshot of a stamped record is byte-identical to that of the same unstamped legacy record (legacy family)", () => {
    const build = (output: any) =>
      JSON.stringify(
        buildExportSnapshot({
          question: "q",
          selectedModels: ["chatgpt", "claude"] as any,
          runDocument: undefined,
          legacy: { output, governanceStatus: "needs_review", governanceMeta: undefined },
        })
      );
    const legacy = build(legacyFamilyRecord());
    expect(build({ ...legacyFamilyRecord(), analysisVersion: CURRENT_ANALYSIS_VERSION })).toBe(legacy);
    expect(build({ ...legacyFamilyRecord(), analysisVersion: 99 })).toBe(legacy);
    // The stored grounding/consensus labels are derived from stored values only (here: stored overallTrust 1 → strong).
    expect(deriveSourceGrounding({ trustSummary: (legacyFamilyRecord() as any).trustSummary })).toBe("strong");
    expect(deriveConsensusLevel({ schemaId: "forecast_speculative", gate: (legacyFamilyRecord() as any).gate } as any)).toBeDefined();
    expect(builderCalls).toEqual([]);
  });

  it("export snapshot of a stamped record is byte-identical to that of the same unstamped legacy record (Milestone-2)", () => {
    const build = (output: any) =>
      JSON.stringify(buildExportSnapshot({ question: "q", selectedModels: ["chatgpt"] as any, runDocument: undefined, milestone2: { output } }));
    const legacy = build(milestone2Record());
    expect(build({ ...milestone2Record(), analysisVersion: CURRENT_ANALYSIS_VERSION })).toBe(legacy);
    expect(build({ ...milestone2Record(), analysisVersion: 99 })).toBe(legacy);
    expect(builderCalls).toEqual([]);
  });

  it("control: the spies DO record a builder call when one runs (the empty-call assertions above are not vacuous)", () => {
    const { computeAdaptiveGate } = require("@/lib/adaptiveSchema/gate");
    computeAdaptiveGate([], 0.5, "forecast_speculative");
    expect(builderCalls).toEqual(["computeAdaptiveGate"]);
  });
});

describe("INC-1 new runs carry the stamp (NC: absent on main 4570b783)", () => {
  it("legacy family (procedural): persistedLegacyOutput.analysisVersion === CURRENT_ANALYSIS_VERSION", async () => {
    jest.resetModules();
    jest.doMock("@/lib/env", () => ({ ...jest.requireActual("@/lib/env"), ADAPTIVE_VERIFICATION_ENABLED: true }));
    jest.doMock("@/lib/connectors/gemini", () => ({
      callGemini: jest.fn().mockResolvedValue({ modelId: "gemini", status: "error", rawText: null, errorMessage: "n/a", latencyMs: 5 }),
    }));
    const { finalizeAdaptiveRun } = await import("@/lib/adaptiveSchema/orchestrate");
    const { SCHEMA_REGISTRY } = await import("@/lib/adaptiveSchema/schemaRegistry");
    const step = (a: string) =>
      JSON.stringify({ goal: "Do the thing.", prerequisites: [], steps: [{ order: 1, action: a }, { order: 2, action: "Finish." }], commonFailures: [] });
    const out = await finalizeAdaptiveRun(
      SCHEMA_REGISTRY.procedural,
      [
        { modelId: "chatgpt", status: "ok", rawText: step("Start."), latencyMs: 1 },
        { modelId: "claude", status: "ok", rawText: step("Begin."), latencyMs: 1 },
      ] as any,
      "How?",
      undefined,
      classification("procedural")
    );
    expect(out.persistedLegacyOutput).toBeDefined();
    expect((out.persistedLegacyOutput as any).analysisVersion).toBe(CURRENT_ANALYSIS_VERSION);
    // The stamp is envelope-only: the computed objects are the same references the live response returns.
    expect(out.persistedLegacyOutput!.gate).toBe(out.gate);
    expect(out.persistedLegacyOutput!.trustSummary).toBe(out.trustSummary);
    expect(classifyAnalysisVersion(out.persistedLegacyOutput)).toEqual({ kind: "known", version: 1, isCurrent: true });
    // A stamped envelope still parses (round trip) and keeps its stamp.
    const parsed = parsePersistedLegacyAdaptiveOutput(clone(out.persistedLegacyOutput));
    expect(parsed.ok && (parsed.output as any).analysisVersion).toBe(CURRENT_ANALYSIS_VERSION);
  });

  it("Milestone 2 (evidence_review): persistedOutput.analysisVersion === CURRENT_ANALYSIS_VERSION", async () => {
    jest.resetModules();
    const { finalizeAdaptiveRun } = await import("@/lib/adaptiveSchema/orchestrate");
    const { SCHEMA_REGISTRY } = await import("@/lib/adaptiveSchema/schemaRegistry");
    const raw = JSON.stringify({
      overallAssessment: "Moderate.",
      dimensions: [{ id: "a", dimension: "Method", assessment: "Fine.", strength: "moderate" }],
      redFlags: [],
      strengths: [],
      applicabilityCaveats: [],
      recommendedChecks: [],
      sources: [],
    });
    const out = await finalizeAdaptiveRun(
      SCHEMA_REGISTRY.evidence_review,
      [
        { modelId: "chatgpt", status: "ok", rawText: raw, latencyMs: 1 },
        { modelId: "claude", status: "ok", rawText: raw, latencyMs: 1 },
      ] as any,
      "q",
      undefined,
      classification("evidence_review")
    );
    expect(out.persistedOutput).toBeDefined();
    expect((out.persistedOutput as any).analysisVersion).toBe(CURRENT_ANALYSIS_VERSION);
    expect(out.persistedOutput!.result).toBe(out.evidenceReview);
    const parsed = parsePersistedAdaptiveOutput(clone(out.persistedOutput));
    expect(parsed.ok && (parsed.output as any).analysisVersion).toBe(CURRENT_ANALYSIS_VERSION);
  });

  it("no classification → no envelope → nothing stamped (stamp exists only on persisted envelopes)", async () => {
    jest.resetModules();
    const { finalizeAdaptiveRun } = await import("@/lib/adaptiveSchema/orchestrate");
    const { SCHEMA_REGISTRY } = await import("@/lib/adaptiveSchema/schemaRegistry");
    const raw = JSON.stringify({ overallAssessment: "x", dimensions: [], redFlags: [], strengths: [], applicabilityCaveats: [], recommendedChecks: [], sources: [] });
    const out = await finalizeAdaptiveRun(SCHEMA_REGISTRY.evidence_review, [{ modelId: "chatgpt", status: "ok", rawText: raw, latencyMs: 1 }] as any, "q");
    expect(out.persistedOutput).toBeUndefined();
    expect("analysisVersion" in out).toBe(false);
  });
});

// ─── Static pin: the read path cannot reach an analysis builder ─────────────────────────────────────────────────────

/** Read-path entry modules: persisted-record parsing, the reload adapters, run read payload, web report shells and the
 * classic/readable report component, and every export format (snapshot, JSON, PDF, DOCX) plus the export routes. */
const READ_PATH_ENTRIES = [
  "lib/adaptiveSchema/analysisVersion.ts",
  "lib/adaptiveSchema/persistedOutput.ts",
  "lib/user/adaptivePersistedOutputAdapter.ts",
  "lib/runs/runReadPayload.ts",
  "lib/research/persistedRunPresentation.ts",
  "lib/adaptiveSchema/exportSnapshot.ts",
  "lib/adaptiveSchema/jsonExport.ts",
  "lib/pdf/AdaptiveResearchDocument.tsx",
  "lib/docx/AdaptiveResearchDocxDocument.ts",
  "lib/research/readableReport/trustSignals.ts",
  "components/adaptive/AdaptivePanelResponse.tsx",
  "components/workspace/PersonalResearchDetailShell.tsx",
  "components/workspace/projects/TeamResearchDetailShell.tsx",
  "app/api/user/runs/[runId]/export/route.ts",
  "app/api/workspaces/[workspaceId]/runs/[runId]/export/route.ts",
];

/** Modules that compute analysis (alignment, scoring, gate, trust, synthesis, the orchestrator). */
const BUILDER_MODULES = [
  "lib/adaptiveSchema/orchestrate.ts",
  "lib/adaptiveSchema/gate.ts",
  "lib/adaptiveSchema/scoring.ts",
  "lib/adaptiveSchema/trustSummary.ts",
  "lib/adaptiveSchema/fieldAlignment.ts",
  "lib/adaptiveSchema/alignment.ts",
  "lib/adaptiveSchema/agreementComparators.ts",
  "lib/adaptiveSchema/synthesisReport.ts",
  "lib/adaptiveSchema/evidenceReviewAlignment.ts",
  "lib/adaptiveSchema/deepResearchAlignment.ts",
  "lib/adaptiveSchema/decisionSupportAlignment.ts",
  "lib/adaptiveSchema/enumAlignment.ts",
  "lib/adaptiveSchema/comparisonAlignment.ts",
  "lib/adaptiveSchema/checklistAlignment.ts",
  "lib/adaptiveSchema/causalAlignment.ts",
  "lib/adaptiveSchema/definitionAlignment.ts",
  "lib/adaptiveSchema/biasBlindspotAlignment.ts",
];

function resolveImport(from: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/")) base = join(ROOT, spec.slice(2));
  else if (spec.startsWith(".")) base = resolvePath(dirname(from), spec);
  else return null;
  for (const c of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

/** Value imports only (`import type` / `export type` are erased at compile time and cannot execute a builder). */
function valueImports(file: string): string[] {
  const src = readFileSync(file, "utf8");
  const out: string[] = [];
  const stmt = /(?:^|\n)\s*(?:import|export)(\s+type)?[\s\S]*?from\s*["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = stmt.exec(src))) if (!m[1]) out.push(m[2]);
  const bare = /(?:^|\n)\s*import\s+["']([^"']+)["']/g;
  while ((m = bare.exec(src))) out.push(m[1]);
  const dyn = /(?:require|import)\(\s*["']([^"']+)["']\s*\)/g;
  while ((m = dyn.exec(src))) out.push(m[1]);
  return out;
}

function closure(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = entries.map((e) => join(ROOT, e));
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const spec of valueImports(f)) {
      const r = resolveImport(f, spec);
      if (r && !seen.has(r)) stack.push(r);
    }
  }
  return new Set([...seen].map((f) => relative(ROOT, f)));
}

describe("INC-1 static pin: no analysis builder is reachable from the read path", () => {
  it("every entry and builder path exists (the pin is not vacuous)", () => {
    for (const p of [...READ_PATH_ENTRIES, ...BUILDER_MODULES]) expect(existsSync(join(ROOT, p))).toBe(true);
  });

  it("the transitive value-import closure of the read-path entries contains no builder module", () => {
    const reached = closure(READ_PATH_ENTRIES);
    expect(reached.size).toBeGreaterThan(50);
    expect(BUILDER_MODULES.filter((b) => reached.has(b))).toEqual([]);
  });

  it("control: the same closure from the write path (runPanelExecution) DOES reach the builders", () => {
    const reached = closure(["lib/runPanelExecution.ts"]);
    expect(reached.has("lib/adaptiveSchema/orchestrate.ts")).toBe(true);
    expect(reached.has("lib/adaptiveSchema/gate.ts")).toBe(true);
    expect(reached.has("lib/adaptiveSchema/trustSummary.ts")).toBe(true);
  });
});
