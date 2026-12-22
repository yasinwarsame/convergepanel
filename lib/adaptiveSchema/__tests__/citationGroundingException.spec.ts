/**
 * Quality INC-3 — the owner frozen-file exception (2026-12-22) for lib/adaptiveSchema/reportSummary.ts, held to exactly
 * one added line. Removing that line must reproduce the frozen original byte for byte (git blob 3ba976c8, sha256
 * 3acc265a), and that original, evaluated here, must render every surface byte-identically for every summary that has no
 * citationApplicability record (flag off, and every record stored before INC-3).
 */
jest.mock("@react-pdf/renderer", () => ({
  Document: "DOCUMENT",
  Page: "PAGE",
  View: "VIEW",
  Text: "TEXT",
  StyleSheet: { create: (styles: unknown) => styles },
  renderToBuffer: jest.fn(),
}));
import { createHash } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import ts from "typescript";
import { buildAdaptiveTrustSummary } from "@/lib/adaptiveSchema/trustSummary";
import { withCitationApplicability } from "@/lib/adaptiveSchema/citationApplicability";
import * as current from "@/lib/adaptiveSchema/reportSummary";
import { TRUST_FIXTURES, schemaOf } from "./fixtures/citationTrustFixtures";

const ORIGINAL_BLOB = "3ba976c88335c289f335d94776061d765d5a9361";
const ORIGINAL_SHA256 = "3acc265a3cc1ddf994d94bc09a48666b5a366980d7fe6e1f399778bbc12e948d";
const ADDED_LINE = '    if (input.trustSummary.citationApplicability?.overall.groundingLevel === "unscored") return "unscored";\n';

const source = readFileSync(join(process.cwd(), "lib/adaptiveSchema/reportSummary.ts"), "utf8");
const original = source.replace(ADDED_LINE, "");

function evaluateOriginal(): typeof current {
  const js = ts.transpileModule(original, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const mod = { exports: {} as any };
  new Function("require", "exports", "module", js)((id: string) => jest.requireActual(id.replace("./", "@/lib/adaptiveSchema/")), mod.exports, mod);
  return mod.exports;
}

describe("INC-3 frozen-file exception: reportSummary.ts", () => {
  it("differs from the frozen original by exactly the one authorized line", () => {
    expect(source.split(ADDED_LINE)).toHaveLength(2);
    const bytes = Buffer.from(original);
    expect(createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])).digest("hex")).toBe(ORIGINAL_BLOB);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(ORIGINAL_SHA256);
  });

  it("the original reads a not-applicable record as Strong; the current function reads it as unscored (the exception is needed)", () => {
    const f = TRUST_FIXTURES[0];
    const flagOn = withCitationApplicability(schemaOf(f.schemaId), f.results, buildAdaptiveTrustSummary(schemaOf(f.schemaId), f.results, f.rows));
    expect(evaluateOriginal().deriveSourceGrounding({ trustSummary: flagOn })).toBe("strong");
    expect(current.deriveSourceGrounding({ trustSummary: flagOn })).toBe("unscored");
  });

  it("tier thresholds are unchanged with and without a scored record", () => {
    const scored = { overall: { groundingLevel: "strong" } } as any;
    for (const [trust, level] of [[1, "strong"], [0.6, "strong"], [0.5999, "moderate"], [0.35, "moderate"], [0.3499, "weak"], [0, "weak"]] as const) {
      expect([trust, current.deriveSourceGrounding({ trustSummary: { perModel: [], overallTrust: trust } })]).toEqual([trust, level]);
      expect([trust, current.deriveSourceGrounding({ trustSummary: { perModel: [], overallTrust: trust, citationApplicability: scored } })]).toEqual([trust, level]);
    }
  });

  it("an unscored record never overrides a Milestone-2 envelope's own source coverage", () => {
    const trustSummary = { perModel: [], overallTrust: 1, citationApplicability: { overall: { groundingLevel: "unscored" } } } as any;
    expect(current.deriveSourceGrounding({ meta: { sourceCoverage: { supportedUnits: 9, totalUnits: 10, ratio: 0.9 } } as any, trustSummary })).toBe("strong");
    expect(current.deriveSourceGrounding({ meta: { sourceBacked: false } as any, trustSummary })).toBe("weak");
  });

  it("flag off: every surface's whole output is identical under the frozen original, for every fixture", async () => {
    const render = async (reportSummary: unknown) => {
      jest.resetModules();
      jest.doMock("@/lib/adaptiveSchema/reportSummary", () => reportSummary);
      const harness = await import("./fixtures/citationParityHarness");
      const out = [];
      for (const f of TRUST_FIXTURES) out.push(await harness.renderEverySurface(f.schemaId, f.results, buildAdaptiveTrustSummary(schemaOf(f.schemaId), f.results, f.rows)));
      jest.dontMock("@/lib/adaptiveSchema/reportSummary");
      return JSON.stringify(out);
    };
    const before = await render(evaluateOriginal());
    expect(before).toContain("Strong");
    expect(await render(current)).toBe(before);
    // Non-vacuity: the substitution reaches every surface.
    expect(await render({ ...current, deriveSourceGrounding: () => "unscored" })).not.toBe(before);
    // Loads the renderer graph three times: an explicit limit, so a loaded machine does not hit the 5 s default.
  }, 60_000);
});
