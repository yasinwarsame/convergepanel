/**
 * Order 5 Contract P — historical parity. Every record here was produced by the shipped 2c17feee builder (so it carries
 * no presentation.disagreementPositionVersion marker, exactly like a historical record) and rendered through every
 * supported consumer at 2c17feee; the hashes in __fixtures__/baseline-2c17fee were captured there, before any Contract P
 * change, and are never regenerated from this branch. An unmarked record must render byte-identically on every surface,
 * and the shared memo generator must produce byte-identical claim / video / legacy-research memos.
 *
 * Timezone (PR #256 CI). The PDF and DOCX exports print the record's timestamps in the process timezone, and assigning
 * process.env.TZ inside a jest test file does not change it (jest gives the test its own copy of process.env). So
 * renderHashes.json, captured at 2c17feee before any Contract P change, holds the capturing machine's timezone
 * (Africa/Nairobi, UTC+3) — kept byte-for-byte. renderHashes.UTC.json holds the same 2c17feee application code and
 * render harness (worktree at 739c110) rendering the same records with TZ=UTC set for the process, as CI runs; it
 * differs from renderHashes.json only in export.pdfTree and export.docxXml. Neither is generated from this branch.
 * The oracle is chosen by the effective timezone; any other timezone fails: run with TZ=UTC.
 */

// Historical renderings (no recorded decision basis) keep the wording they were issued with, so they are
// compared with the Production-origin oracles as is (no label mock).
jest.mock("@/components/AuthProvider", () => ({ useAuth: () => ({ user: { uid: "u1" }, authReady: true }) }));
jest.mock("@react-pdf/renderer", () => ({ Document: "DOCUMENT", Page: "PAGE", View: "VIEW", Text: "TEXT", Link: "LINK", Image: "IMAGE", StyleSheet: { create: (s: unknown) => s }, Font: { register: () => undefined }, renderToBuffer: jest.fn() }));

import { createHash } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { generateVerificationMemo } from "@/lib/verification/generateMemo";
import { SCENARIOS } from "./o5pScenarios";
import { SHARED_MEMO_INPUTS, normalizeMemo, renderRecord } from "./o5pRender";
import { stripAnalysisNoticeHtml } from "@/components/adaptive/__tests__/analysisNoticeStrip";

const FIXTURES = join(__dirname, "__fixtures__", "baseline-2c17fee");
const records: Record<string, any> = JSON.parse(readFileSync(join(FIXTURES, "records.json"), "utf8"));
type Hashes = Record<string, Record<string, string | null>>;
const readHashes = (file: string): Hashes => JSON.parse(readFileSync(join(FIXTURES, file), "utf8"));
const ORACLE_BY_TIMEZONE: Record<string, Hashes> = { "Africa/Nairobi": readHashes("renderHashes.json"), UTC: readHashes("renderHashes.UTC.json") };
const UTC_NAMES = new Set(["UTC", "Etc/UTC", "Etc/GMT", "GMT", "Etc/Universal", "Universal", "Etc/Zulu", "Zulu"]);
const EFFECTIVE_TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const ORACLE_TIMEZONE = UTC_NAMES.has(EFFECTIVE_TIMEZONE) ? "UTC" : EFFECTIVE_TIMEZONE;
const renderHashes: Hashes | undefined = ORACLE_BY_TIMEZONE[ORACLE_TIMEZONE];
const TIMEZONE_KEYS = ["export.docxXml", "export.pdfTree"];
const sharedMemos: Record<string, string> = JSON.parse(readFileSync(join(FIXTURES, "sharedMemos.json"), "utf8"));
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/**
 * Executing-model attribution (owner rule, connector fail-closed pass, 2026-11-05): a slot the run records as
 * substituted is named by the model that wrote it, "DeepSeek (substituting Claude)", never as the requested model. The
 * 2c17feee oracle predates that rule, so for a scenario whose rows record a substitution the outputs that name that
 * slot are pinned EXACTLY here instead — full sha-256 of the rendered output (any dropped, duplicated or reverted label
 * changes it) plus, per output key, the exact count of the executing label and of executing-model chips (neutral dot +
 * label) — captured on this branch at the commit that
 * introduced the file (see its `capturedAt`). Every other output of that scenario, and every output of every scenario
 * with no recorded substitution, is still held to the untouched 2c17feee oracle. No output is transformed before hashing.
 */
type AttributionPins = {
  capturedAt: string;
  label: string;
  /** A chip naming the executing model: the neutral dot (never the requested model's identity colour), then the label. */
  chipMarkup: string;
  scenarios: Record<string, { hashes: Record<string, Record<string, string>>; labelCounts: Record<string, number>; executingChipCounts: Record<string, number> }>;
};
const ATTRIBUTION: AttributionPins = JSON.parse(readFileSync(join(__dirname, "__fixtures__", "executing-attribution", "renderHashes.json"), "utf8"));
const hasRecordedSubstitution = (rows: any[]) => rows.some((r) => r && r.status === "substituted");
/**
 * Order 35 A (F-1, owner ruling): the research memo states the verified count of independent executing models that
 * answered. Exactly the listed scenario / output keys are superseded, by exact hash; the 2c17feee oracle files are
 * untouched and every superseded entry's `sealed` hash must equal them (asserted below), so nothing else moved.
 */
type MemoSupersession = { entries: Record<string, Record<string, { sealed: string; superseding: string } | string>> };
const F1: MemoSupersession = JSON.parse(readFileSync(join(__dirname, "__fixtures__", "order35-f1", "memoSupersession.json"), "utf8"));
const F1_KEYS = ["text.memo", "text.memoInput"];
const f1Overlay = (name: string): Record<string, string> =>
  Object.fromEntries(F1_KEYS.filter((k) => typeof F1.entries[name]?.[k] === "object").map((k) => [k, (F1.entries[name][k] as { superseding: string }).superseding]));

const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

/**
 * Doc 14 PR-1 R4 (owner ruling 2026-11-18: every explanatory claim sentence needs the distinct executed models behind it).
 * These three legacy claim memo inputs record no model independence and no executing identity, so the claim memo now
 * fails closed: no "N AI models evaluated this claim independently", no models summary sentence, no "WHERE MODELS
 * AGREE / DISAGREE" — slot wording instead. Exactly these keys are superseded, by exact hash of the new memo; the
 * 2c17feee oracle file is untouched and each `sealed` hash must equal its entry (asserted), so nothing else moved.
 */
const R4_CLAIM_MEMO_SUPERSESSION: Record<string, { sealed: string; superseding: string }> = {
  "claim.confirmed": { sealed: "6a5c4190a7461429fa088af4dff09207df678667d4b0122ed9918d13ca6724d8", superseding: "55179cb313e41dbaa803bf79179a6738a9eae6aa8d9ab02a0893ad932132e915" },
  "claim.disputed": { sealed: "1d126adb2e728903e35436319daf1654347f1dca76c06b7b66ee876848440e34", superseding: "27e71edd16bbdc725ba353a0d2ef120524077f29a55e77bf85cea541ddef64bc" },
  "claim.carryingAdaptiveMarker": { sealed: "c24952915c11073ced9fdaa911c56e5cbb9069de72772dcb4bfc93e5def304fc", superseding: "ab115afbbcaa7048bdb66b83379b0c36d17121626099b86232f0f00a63201221" },
};

describe("Contract P historical parity (2c17feee oracles)", () => {
  it("runs in a timezone a 2c17feee oracle was captured in (run with TZ=UTC)", () => {
    expect([EFFECTIVE_TIMEZONE, renderHashes !== undefined]).toEqual([EFFECTIVE_TIMEZONE, true]);
  });

  it("the two oracles agree on every output except the two that print a timestamp, and differ on those", () => {
    const nairobi = ORACLE_BY_TIMEZONE["Africa/Nairobi"];
    const utc = ORACLE_BY_TIMEZONE.UTC;
    expect(Object.keys(utc).sort()).toEqual(Object.keys(nairobi).sort());
    for (const name of Object.keys(nairobi)) {
      expect([name, Object.keys(utc[name]).sort()]).toEqual([name, Object.keys(nairobi[name]).sort()]);
      for (const key of Object.keys(nairobi[name])) {
        if (TIMEZONE_KEYS.includes(key) && nairobi[name][key] !== null) expect([name, key, utc[name][key] !== nairobi[name][key]]).toEqual([name, key, true]);
        else expect([name, key, utc[name][key]]).toEqual([name, key, nairobi[name][key]]);
      }
    }
  });

  it("covers every fixture scenario, and no historical record carries the marker", () => {
    expect(Object.keys(records).sort()).toEqual(SCENARIOS.map((s) => s.name).sort());
    for (const rec of Object.values(records)) expect(JSON.stringify(rec)).not.toContain("disagreementPositionVersion");
  });

  it.each(SCENARIOS.map((s) => s.name))("%s: every consumer renders the unmarked record byte-identically", async (name) => {
    const scenario = SCENARIOS.find((s) => s.name === name)!;
    const outputs = await renderRecord(JSON.parse(JSON.stringify(records[name])), scenario.results());
    // D-3 (2026-11-02): the owner-approved analysis-availability notice is removed before hashing against the 2c17feee
    // oracle, and required exactly where the record's synthesis is degraded (the narrative-failure scenario) and nowhere else.
    let notices = 0;
    const labelCounts: Record<string, number> = {};
    const chipCounts: Record<string, number> = {};
    const actual = Object.fromEntries(
      Object.entries(outputs).map(([k, v]) => {
        if (v === null) return [k, null];
        const stripped = stripAnalysisNoticeHtml(v);
        // Review MINOR-5: never more than one notice in one rendered output.
        expect([name, k, stripped.count <= 1]).toEqual([name, k, true]);
        notices += stripped.count;
        labelCounts[k] = occurrences(stripped.markup, ATTRIBUTION.label);
        chipCounts[k] = occurrences(stripped.markup, ATTRIBUTION.chipMarkup + ATTRIBUTION.label);
        return [k, sha(stripped.markup)];
      })
    );
    expect([name, notices > 0]).toEqual([name, records[name]?.synthesisReport?.degraded === true]);
    expect(renderHashes).toBeDefined();
    const pins = ATTRIBUTION.scenarios[name];
    // Pinned exactly where (and only where) the run records a substitution.
    expect([name, pins !== undefined]).toEqual([name, hasRecordedSubstitution(scenario.results() as any[])]);
    if (!pins) {
      // No recorded substitution: the untouched 2c17feee oracle, every output, and the executing label nowhere.
      expect(actual).toEqual({ ...renderHashes![name], ...f1Overlay(name) });
      expect(Object.values(labelCounts).every((n) => n === 0)).toBe(true);
      return;
    }
    // Exact executing-label and executing-chip counts per output key (every key, zeros included).
    expect(labelCounts).toEqual(pins.labelCounts);
    expect(chipCounts).toEqual(pins.executingChipCounts);
    const pinnedForTimezone = pins.hashes[ORACLE_TIMEZONE];
    expect(pinnedForTimezone).toBeDefined();
    // Outputs that name the substituted slot: the exact pinned rendering. Every other output: the 2c17feee oracle.
    expect(Object.keys(pinnedForTimezone).sort()).toEqual(Object.keys(labelCounts).filter((k) => labelCounts[k] > 0).sort());
    for (const k of Object.keys(pinnedForTimezone)) expect([k, pinnedForTimezone[k] !== renderHashes![name][k]]).toEqual([k, true]);
    expect(actual).toEqual({ ...renderHashes![name], ...pinnedForTimezone, ...f1Overlay(name) });
  });

  it("Order 35 F-1: the supersession touches exactly two scenarios' memo outputs, each over its untouched sealed hash", () => {
    expect(Object.keys(F1.entries).sort()).toEqual(["factual-single", "generic-substituted-and-failed"]);
    for (const [name, e] of Object.entries(F1.entries)) {
      const keys = Object.keys(e).filter((k) => typeof e[k] === "object");
      expect([name, keys.sort()]).toEqual([name, [...F1_KEYS].sort()]);
      for (const k of keys) {
        const { sealed, superseding } = e[k] as { sealed: string; superseding: string };
        for (const tz of Object.keys(ORACLE_BY_TIMEZONE)) expect([name, k, tz, ORACLE_BY_TIMEZONE[tz][name][k]]).toEqual([name, k, tz, sealed]);
        expect([name, k, superseding === sealed]).toEqual([name, k, false]);
        // A superseded memo output is never one an attribution pin also overrides.
        expect([name, k, ATTRIBUTION.scenarios[name]?.hashes?.[ORACLE_TIMEZONE]?.[k]]).toEqual([name, k, undefined]);
      }
    }
  });

  it.each(Object.keys(SHARED_MEMO_INPUTS).filter((k) => !(k in R4_CLAIM_MEMO_SUPERSESSION)))("shared memo generator: %s is byte-identical", (key) => {
    expect(normalizeMemo(generateVerificationMemo(JSON.parse(JSON.stringify(SHARED_MEMO_INPUTS[key]))))).toBe(sharedMemos[key]);
  });

  it.each(Object.keys(R4_CLAIM_MEMO_SUPERSESSION))("doc 14 PR-1 R4: shared memo generator %s is superseded by exact hash, over its untouched sealed entry", (key) => {
    const { sealed, superseding } = R4_CLAIM_MEMO_SUPERSESSION[key];
    const memo = normalizeMemo(generateVerificationMemo(JSON.parse(JSON.stringify(SHARED_MEMO_INPUTS[key]))));
    if (process.env.R4_SUPERSESSION_DUMP) require("fs").appendFileSync(process.env.R4_SUPERSESSION_DUMP, JSON.stringify({ key, sealed: sha(sharedMemos[key]), superseding: sha(memo), memo }) + "\n");
    expect([key, sha(sharedMemos[key])]).toEqual([key, sealed]);
    expect([key, sha(memo)]).toEqual([key, superseding]);
    expect(superseding).not.toBe(sealed);
    // Fail closed: the legacy input records no independence or identity, so nothing is stated as agreement between models.
    expect(memo).not.toMatch(/AI models evaluated this claim independently|largely supported|Models diverged|WHERE MODELS (AGREE|DISAGREE)|independently evaluated by/);
  });
});
