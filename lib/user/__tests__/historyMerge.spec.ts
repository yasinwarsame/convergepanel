/**
 * the History list: the server's governance state is authoritative over the browser's copies.
 * Counterexample: a run created in this browser is cached with `at` = its completion
 * time, later than the server row's `at` (createdAt), so the previous merge kept the cached status and a later server
 * BLOCK was never shown.
 */
import { mergeHistoryById, withoutVersionStates } from "@/lib/user/historyMerge";
import { governanceStatusPresentation } from "@/lib/governance/approvalPresentation";

const identity = (p: unknown) => p;
const research = (over: Record<string, unknown>) => ({ id: "run-1", type: "research", at: "2026-12-01T10:00:00.000Z", question: "q", selectedModels: [], ...over });
const label = (i: { governanceStatus?: unknown; governanceVersionState?: unknown }) => governanceStatusPresentation(i.governanceStatus as string, i.governanceVersionState)?.label ?? null;

describe("server governance state wins over cached state", () => {
  it("COUNTEREXAMPLE: a later server block beats a cached copy with a newer timestamp", () => {
    const cached = research({ at: "2026-12-01T10:05:00.000Z", governanceStatus: "needs_review" }); // local insert: completion time
    const server = research({ at: "2026-12-01T10:00:00.000Z", governanceStatus: "blocked", governanceVersionState: "verified" }); // createdAt
    const [m] = mergeHistoryById([cached], [server], identity);
    expect(m.governanceStatus).toBe("blocked");
    expect(label(m)).toBe("Blocked");
    expect(m.at).toBe("2026-12-01T10:05:00.000Z"); // other presentation fields keep their merge rule
  });
  it("a later server supersession beats a cached verified approval", () => {
    const cached = research({ at: "2026-12-01T10:05:00.000Z", governanceStatus: "approved", governanceVersionState: "verified" });
    const server = research({ governanceStatus: "approved", governanceVersionState: "superseded" });
    const [m] = mergeHistoryById([cached], [server], identity);
    expect(m.governanceVersionState).toBe("superseded");
    expect(label(m)).toBe("Earlier version approved");
  });
  it("the server's 'no status' is authoritative too (a cached approval does not survive)", () => {
    const cached = research({ at: "2026-12-01T10:05:00.000Z", governanceStatus: "approved", governanceVersionState: "verified" });
    const [m] = mergeHistoryById([cached], [research({})], identity);
    expect(m.governanceStatus).toBeUndefined();
    expect(m.governanceVersionState).toBeUndefined();
  });
  it("an unknown historical state from the server stays unverified", () => {
    const [m] = mergeHistoryById([research({ at: "2026-12-01T10:05:00.000Z", governanceStatus: "approved", governanceVersionState: "verified" })], [research({ governanceStatus: "approved" })], identity);
    expect(label(m)).toBe("Approval not verified");
  });
  it("claims and videos: the server status wins too", () => {
    const claim = (o: Record<string, unknown>) => ({ id: "c-1", type: "verification", at: "2026-12-01T10:00:00.000Z", ...o });
    const [m] = mergeHistoryById([claim({ governanceStatus: "approved" })], [claim({ governanceStatus: "blocked" })], identity);
    expect(m.governanceStatus).toBe("blocked");
    // The server's "no status" for a claim is authoritative too: a cached approval does not survive it.
    const [c2] = mergeHistoryById([claim({ governanceStatus: "approved" })], [claim({})], identity);
    expect(c2.governanceStatus).toBeUndefined();
    const video = (o: Record<string, unknown>) => ({ id: "v-1", type: "video_verification", at: "2026-12-01T10:00:00.000Z", ...o });
    const [v] = mergeHistoryById([video({ governanceStatus: "approved" })], [video({})], identity);
    expect(v.governanceStatus).toBeUndefined();
  });
});

describe("no cached or in-memory copy asserts a verified approval", () => {
  it("cache restore / persist / reload start strip every version state (loading, offline and failed reads stay unverified)", () => {
    const items = [research({ governanceStatus: "approved", governanceVersionState: "verified" }), research({ id: "run-2", governanceStatus: "blocked" })];
    const stripped = withoutVersionStates(items);
    expect(stripped.map((i) => (i as Record<string, unknown>).governanceVersionState)).toEqual([undefined, undefined]);
    expect(stripped.map(label)).toEqual(["Approval not verified", "Blocked"]);
    expect(items[0].governanceVersionState).toBe("verified"); // pure: input not mutated
  });
  it("in-session: an item not on the refreshed page keeps no verified state after a reload starts", () => {
    const held = [research({ governanceStatus: "approved", governanceVersionState: "verified" })];
    const afterReloadStart = withoutVersionStates(held);
    const afterFailedRead = afterReloadStart; // a failed read applies nothing
    expect(label(afterFailedRead[0])).toBe("Approval not verified");
  });
  it("page.tsx wires the shared merge, strips on restore/persist and at every reload start, and applies only the latest response", () => {
    const src = (jest.requireActual("fs") as typeof import("fs")).readFileSync("app/page.tsx", "utf8");
    expect(src).toContain("return mergeHistoryByIdShared(existing, incoming,");
    expect(src).toContain("if (Array.isArray(parsed)) setHistoryItems(withoutVersionStates(parsed));");
    expect(src).toContain("JSON.stringify(withoutVersionStates(historyItems.slice(0, MAX_HISTORY_LOCAL_STORAGE)))");
    expect(src).toMatch(/const seq = \+\+historyLoadSeq\.current;\n\s+\/\/ until this page answers[^\n]*\n\s+setHistoryItems\(\(prev\) => withoutVersionStates\(prev\)\);/);
    expect(src).toMatch(/if \(seq !== historyLoadSeq\.current\) return;\n\s+if \(!data\.ok\)/); // out-of-order responses are dropped
  });
});
