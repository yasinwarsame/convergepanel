/**
 * Cached status and rendition marking.
 *  - a JSON rendition states, in machine-readable form, that its governance status is the decision recorded at
 *       issuance and that the file asserts no current authorization (the established `governance` field is unchanged).
 *  - a cached or not-yet-confirmed claim/video approval is never presented as a current "Approved": History rows,
 *       the record-read path and the result badges.
 */
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, className }: Record<string, unknown>) => require("react").createElement("a", { href, className }, children as never),
}));
let auth: { user: { uid: string; email: string } | null; authReady: boolean } = { user: { uid: "uid-owner", email: "owner@example.com" }, authReady: true };
jest.mock("@/components/AuthProvider", () => ({ useAuth: () => auth }));
const mockedAuthedFetch = jest.fn();
jest.mock("@/lib/client/authedFetch", () => ({ authedFetch: (...a: unknown[]) => mockedAuthedFetch(...a) }));
jest.mock("@/hooks/useUserPlan", () => ({ useUserPlan: () => ({ plan: "pro", governanceAssignedReviewerEmail: null }) }));

import { createElement } from "react";
import TestRenderer, { act } from "react-test-renderer";
import { createCommitted } from "@/lib/__tests__/reactTestRendererCommitted";
import { createHash } from "crypto";
import ClaimVerificationResult from "@/components/ClaimVerificationResult";
import VideoVerificationResult from "@/components/VideoVerificationResult";
import { GovernanceChip } from "@/components/shared/GovernanceChip";
import { claimFixture, videoFixture } from "@/components/verification/__tests__/verificationResultFixtures";
import { governanceStatusPresentation } from "@/lib/governance/approvalPresentation";
import { mergeHistoryById, withoutVersionStates } from "@/lib/user/historyMerge";
import { regenerateHistoricalExport, exportIntegrityHeaders } from "@/lib/adaptiveSchema/exportIssuanceIntegrity";
import { renderAdaptiveResearchJsonV1 } from "@/lib/adaptiveSchema/jsonExport";
import { adaptiveResearchJsonExportV1Schema } from "@/lib/adaptiveSchema/jsonExportSchema";

const text = (r: TestRenderer.ReactTestRenderer) => JSON.stringify(r.toJSON());
async function flush() {
  for (let i = 0; i < 4; i += 1) await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
}
async function mount(component: unknown, props: Record<string, unknown>) {
  let r!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(createElement(component as never, props as never));
  });
  await flush();
  return r;
}
beforeEach(() => {
  jest.clearAllMocks();
  auth = { user: { uid: "uid-owner", email: "owner@example.com" }, authReady: true };
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("presentation rule: a cached copy never presents a current approval", () => {
  it("cached approval -> 'Approved (cached)', not a current approval; a cached block stays a block", () => {
    const a = governanceStatusPresentation("approved", "verified", { cached: true })!;
    expect(a.label).toBe("Approved (cached)");
    expect(a.isCurrentApproval).toBe(false);
    expect(a.tone).toBe("unverified");
    expect(governanceStatusPresentation("blocked", "verified", { cached: true })!.label).toBe("Blocked");
    expect(governanceStatusPresentation("approved", "verified")!.label).toBe("Approved"); // server-confirmed unchanged
  });
  it("History chip: a cached claim/video approval shows the cached label", () => {
    const cached = createCommitted(createElement(GovernanceChip, { status: "approved", singleVersionRecord: true, statusCached: true }));
    expect(text(cached)).toContain("Approved (cached)");
    const live = createCommitted(createElement(GovernanceChip, { status: "approved", singleVersionRecord: true }));
    expect(text(live)).toContain('"Approved"');
  });
});

describe("History: the cached flag is set on every browser copy and cleared only by a server row", () => {
  type Row = { id: string; type: string; at: string; governanceStatus?: unknown; governanceStatusCached?: boolean };
  const claim = (o: Record<string, unknown>): Row => ({ id: "c-1", type: "verification", at: "2026-12-01T10:00:00.000Z", ...o });
  const video = (o: Record<string, unknown>): Row => ({ id: "v-1", type: "video_verification", at: "2026-12-01T10:00:00.000Z", ...o });
  it("restore / persist / reload start mark statuses cached (offline: never 'Approved')", () => {
    const [c, v, none] = withoutVersionStates([claim({ governanceStatus: "approved" }), video({ governanceStatus: "approved" }), claim({ id: "c-2" })]);
    expect((c as Record<string, unknown>).governanceStatusCached).toBe(true);
    expect((v as Record<string, unknown>).governanceStatusCached).toBe(true);
    expect((none as Record<string, unknown>).governanceStatusCached).toBeUndefined();
  });
  it("a server row clears it (same or new status); a row missing from the server page stays cached", () => {
    const held = withoutVersionStates([claim({ governanceStatus: "approved" }), video({ governanceStatus: "approved" }), claim({ id: "c-old", governanceStatus: "approved" })]);
    const merged = mergeHistoryById(held, [claim({ governanceStatus: "approved" }), video({})], (p) => p);
    const by = Object.fromEntries(merged.map((m) => [m.id, m as Record<string, unknown>]));
    expect(by["c-1"].governanceStatusCached).toBeUndefined();
    expect(by["c-1"].governanceStatus).toBe("approved");
    expect(by["v-1"].governanceStatus).toBeUndefined();
    expect(by["c-old"].governanceStatusCached).toBe(true);
  });
  it("a server-only row is never cached", () => {
    const [m] = mergeHistoryById([], [claim({ governanceStatus: "approved", governanceStatusCached: true })], (p) => p);
    expect((m as Record<string, unknown>).governanceStatusCached).toBeUndefined();
  });
  it("page.tsx: chip receives the flag; the record-read path takes the server status verbatim (no cached fallback)", () => {
    const src = (jest.requireActual("fs") as typeof import("fs")).readFileSync("app/page.tsx", "utf8");
    expect(src).toContain('statusCached={item.governanceStatusCached === true}');
    expect(src).toContain("governanceStatus: payload.governanceStatus ?? undefined, governanceStatusCached: undefined");
    expect(src).toContain("governanceStatus: record.governanceStatus, // the record read is authoritative");
    expect(src).not.toContain("payload.governanceStatus ?? h.governanceStatus");
    expect(src).not.toContain("record.governanceStatus ?? h.governanceStatus");
  });
});

describe("result views: the payload's status is 'cached' until the server governance read answers", () => {
  const CASES = [
    { name: "claim", component: ClaimVerificationResult, fixture: (o: Record<string, unknown>) => claimFixture(o as never) },
    { name: "video", component: VideoVerificationResult, fixture: (o: Record<string, unknown>) => videoFixture(o as never) },
  ];
  const CACHED_TITLE = "Approved when last saved in this browser";
  it.each(CASES)("$name: offline / failed read -> cached wording, never 'Governance: Approved'", async ({ component, fixture }) => {
    mockedAuthedFetch.mockRejectedValue(new Error("offline"));
    const r = await mount(component, { data: fixture({ governanceStatus: "approved" }), onVerifyAnother: jest.fn() });
    expect(text(r)).toContain(CACHED_TITLE);
    expect(text(r)).not.toContain('"Governance: Approved"');
  });
  it.each(CASES)("$name: signed out (no read possible) -> cached wording", async ({ component, fixture }) => {
    auth = { user: null, authReady: true };
    const r = await mount(component, { data: fixture({ governanceStatus: "approved" }), onVerifyAnother: jest.fn() });
    expect(mockedAuthedFetch).not.toHaveBeenCalled();
    expect(text(r)).toContain(CACHED_TITLE);
  });
  it.each(CASES)("$name: a successful server read -> 'Governance: Approved'; a server block replaces a cached approval", async ({ component, fixture }) => {
    mockedAuthedFetch.mockResolvedValue({ ok: true, json: async () => ({ ok: true, governanceStatus: "approved" }) });
    const r = await mount(component, { data: fixture({ governanceStatus: "approved" }), onVerifyAnother: jest.fn() });
    expect(text(r)).toContain("Governance: Approved");
    expect(text(r)).not.toContain(CACHED_TITLE);
    mockedAuthedFetch.mockResolvedValue({ ok: true, json: async () => ({ ok: true, governanceStatus: "blocked" }) });
    const b = await mount(component, { data: fixture({ verificationId: "other", governanceStatus: "approved" }), onVerifyAnother: jest.fn() });
    expect(text(b)).toContain("Governance: Blocked");
  });
  it.each(CASES)("$name: the FIRST render (before any effect runs) already uses the cached wording — no 'Approved' flash", ({ component, fixture }) => {
    const { renderToStaticMarkup } = jest.requireActual("react-dom/server") as typeof import("react-dom/server");
    const html = renderToStaticMarkup(createElement(component as never, { data: fixture({ governanceStatus: "approved" }), onVerifyAnother: () => {} } as never));
    expect(html).toContain(CACHED_TITLE);
    expect(html).not.toContain(">Governance: Approved<");
  });
  it.each(CASES)("$name: a cached block is still shown as blocked before the read", async ({ component, fixture }) => {
    mockedAuthedFetch.mockRejectedValue(new Error("offline"));
    const r = await mount(component, { data: fixture({ governanceStatus: "blocked" }), onVerifyAnother: jest.fn() });
    expect(text(r)).toContain("Governance: Blocked");
  });
});

describe("JSON rendition: machine-readable distinction, established fields unchanged", () => {
  const record = (status: unknown) =>
    ({
      version: 1, exportId: "exp-x", runId: "run-x", schemaId: "financial_valuation", schemaFamily: "legacy", schemaVersion: 1, reportVersion: 1,
      createdAt: "2026-01-01T00:00:00.000Z", createdBy: "uid-x", format: "json", artifactStatus: "ready", classification: "confidential",
      governanceStatusAtExport: { family: "legacy", status },
      reportSnapshot: { question: "q", models: [{ modelId: "chatgpt", ok: true }], reportTypeLabel: "Financial Analysis", consensusLevel: "weak", sourceGroundingLevel: "strong", reportGeneratedAt: "2026-01-01T00:00:00.000Z",
        legacy: { schemaId: "financial_valuation", alignedClaims: [] } },
      exportMetadata: { exportId: "exp-x", runId: "run-x", schemaVersion: 1, exportedSections: ["reportSnapshot.legacy"], createdAt: "2026-01-01T00:00:00.000Z", requestingUser: "uid-x", finalReportVersion: 1 },
    }) as never;
  const render = async (r: Parameters<typeof renderAdaptiveResearchJsonV1>[0]) => ({ bytes: renderAdaptiveResearchJsonV1(r).bytes });
  it("rendition: kind, issuance basis and 'not_asserted' current authorization; governance.status kept as recorded", async () => {
    const rec = record("approved") as Record<string, any>;
    rec.exportMetadata.fileHash = "0".repeat(64); // does not reproduce
    const out = await regenerateHistoricalExport(rec as never, render, "2026-12-05T00:00:00.000Z");
    expect(out.integrity).toBe("new_rendition");
    const json = JSON.parse(out.bytes.toString("utf8"));
    expect(json.export.rendition).toMatchObject({ kind: "new_rendition", governanceStatusBasis: "recorded_at_issuance", currentAuthorization: "not_asserted", originalFileHash: "0".repeat(64) });
    expect(json.governance).toEqual({ family: "legacy", status: "approved" }); // established meaning, not redefined
    expect(adaptiveResearchJsonExportV1Schema.safeParse(json).success).toBe(true);
    const bad = { ...json, export: { ...json.export, rendition: { ...json.export.rendition, currentAuthorization: "verified" } } };
    expect(adaptiveResearchJsonExportV1Schema.safeParse(bad).success).toBe(false);
    const h = exportIntegrityHeaders(out);
    expect(h["X-Export-Governance-Status-Basis"]).toBe("recorded_at_issuance");
    expect(h["X-Export-Current-Authorization"]).toBe("not_asserted");
  });
  it("an original stays byte-identical (no rendition block); its headers still state the issuance basis", async () => {
    const rec = record("approved") as Record<string, any>;
    const issued = renderAdaptiveResearchJsonV1(rec as never).bytes;
    rec.exportMetadata.fileHash = createHash("sha256").update(issued).digest("hex");
    const out = await regenerateHistoricalExport(rec as never, render);
    expect(out.integrity).toBe("original_reproduced");
    expect(Buffer.compare(out.bytes, issued)).toBe(0);
    expect(JSON.parse(out.bytes.toString("utf8")).export.rendition).toBeUndefined();
    expect(exportIntegrityHeaders(out)["X-Export-Current-Authorization"]).toBe("not_asserted");
  });
});
