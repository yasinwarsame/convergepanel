/**
 * rrc-v1 fingerprint compatibility, as an explicit before/after canonicalisation comparison.
 *  BEFORE = Production 6808b145's lib/governance/reportReviewContent.ts, vendored byte for byte (git blob pinned below).
 *  AFTER  = this branch's module (adds only an optional `maxBytes`, defaulting to the same 900,000 bytes).
 * Checks: (1) for every fixture, BEFORE and AFTER produce the identical canonical string and digest (no existing digest
 * changes); (2) recording an automated supersession (status + governanceMeta.automatedSuperseded) leaves a run's team
 * Report Review fingerprint AND its legacy digest unchanged; (3) recording it as a new TOP-LEVEL field instead would
 * change the team fingerprint, which is why it is nested under governanceMeta.
 */
import { createHash } from "crypto";
import { readFileSync } from "fs";
import path from "path";
import * as before from "./fixtures/reportReviewContent.prod6808b145";
import * as after from "@/lib/governance/reportReviewContent";
import { legacyReviewedContent, supersedeAutomatedStatusForNewContent } from "@/lib/governance/legacyReviewBinding";

const VENDORED = path.join(__dirname, "fixtures/reportReviewContent.prod6808b145.ts");
const PROD_BLOB = "04cb35f2d2fdee642a95c05e5bbbcf77706739f1";
const gitBlob = (b: Buffer) => createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest("hex");

const teamRun = (extra: Record<string, unknown> = {}) => ({
  userId: "u1", workspaceId: "ws-1", projectId: "p1", question: "q", status: "complete",
  runDocument: { perModel: [{ model: "m1", status: "ok", text: "answer", tokenUsage: { total: 9 } }] },
  synthesizedStructuredReport: { executiveSummary: "s", keyFindings: [{ claim: "A" }] },
  reportReview: { status: "submitted", cycle: 1 },
  ...extra,
});
const FIXTURES: Array<[string, Record<string, unknown>]> = [
  ["team report-review run", teamRun()],
  ["with legacy governance state", teamRun({ governanceStatus: "approved", governanceReasons: ["r"], governanceMeta: { policyVersion: 3, evaluatedAt: "2026-11-20T10:00:05.000Z" } })],
  ["with a human decision", teamRun({ governanceReviewedBy: "rev", governanceReviewedAt: "2026-11-20T11:00:00.000Z" })],
  ["over the 900,000-byte default", teamRun({ question: "q".repeat(950_000) })],
  ["unrepresentable value", teamRun({ questionContext: Object.create({ geo: true }) })],
];

it("the vendored BEFORE module is Production 6808b145's file, byte for byte", () => {
  expect(gitBlob(readFileSync(VENDORED))).toBe(PROD_BLOB);
});

it.each(FIXTURES)("%s: BEFORE and AFTER give the identical canonical form and fingerprint", (_n, run) => {
  expect(after.canonicalReportReviewContent(run)).toEqual(before.canonicalReportReviewContent(run));
  expect(after.computeReportReviewContentFingerprint(run)).toEqual(before.computeReportReviewContentFingerprint(run));
});

it("recording an automated supersession changes neither the team fingerprint nor the legacy digest", () => {
  const run = teamRun({ governanceStatus: "approved", governanceMeta: { policyVersion: 3, evaluatedAt: "2026-11-20T10:00:05.000Z" } });
  const s = supersedeAutomatedStatusForNewContent(run, null, "2026-12-04T00:00:00.000Z", "content_extended")!;
  expect(s).not.toBeNull();
  // Firestore merge semantics for the patch: top-level fields replaced, governanceMeta merged.
  const merged = { ...run, ...s.patch, governanceMeta: { ...(run.governanceMeta as object), ...(s.patch.governanceMeta as object) } };
  expect(Object.keys(s.patch).sort()).toEqual(["governanceMeta", "governanceStatus"]);
  expect(before.computeReportReviewContentFingerprint(merged)).toEqual(before.computeReportReviewContentFingerprint(run));
  expect(after.computeReportReviewContentFingerprint(merged)).toEqual(after.computeReportReviewContentFingerprint(run));
  expect(legacyReviewedContent(merged)).toEqual(legacyReviewedContent(run));
});

it("a top-level governanceAutomatedSuperseded field WOULD change the team fingerprint", () => {
  const run = teamRun({ governanceStatus: "approved" });
  const withTopLevel = { ...run, governanceAutomatedSuperseded: { pending: true } };
  const a = before.computeReportReviewContentFingerprint(run);
  const b = before.computeReportReviewContentFingerprint(withTopLevel);
  expect(a.ok && b.ok && a.fingerprint.digest !== b.fingerprint.digest).toBe(true);
});
