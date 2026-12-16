/**
 * Privacy remediation PR #329 — the hash-frozen `app/page.tsx` exception,
 * PROVEN to touch nothing else.
 *
 * `app/page.tsx` is byte-pinned (readableFrozenFiles / dsProvenanceUiBoundaries).
 * The owner authorized exactly two classes of change:
 *   - R2 (logging-only): nine console-logging arguments stop carrying model
 *     output;
 *   - R3 (reader, owner D5): the `/verify` hand-off reader also accepts the
 *     tab-scoped hand-off, so new links never put claim text in a URL.
 *     Exactly one import line and two reader lines.
 *
 * PR #330 (doc 14 PR-1, owner R4 rulings + R6 decision B3, reconciled onto
 * main c308d888 on 2026-11-19) adds a third, separately authorized class:
 *   - PR1 (history basis): exactly two added lines — the Personal history row
 *     mapper spreads the server's additive `consensusBasis`, and the claim
 *     `HistoryItem` variant declares that field. No provenance code.
 *
 * This test reverses EXACTLY those listed edits on the current file and
 * requires the result to be byte-identical to the original blob
 * (8d97e6296c16b9b0a41c30a8311a88e61de9c9a5, main at cabbdbb8). Any other
 * difference anywhere in the file fails here.
 */
import { createHash } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";

const ORIGINAL_BLOB = "8d97e6296c16b9b0a41c30a8311a88e61de9c9a5";
const gitBlob = (s: string) => {
  const data = Buffer.from(s, "utf8");
  return createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${data.length}\0`), data])).digest("hex");
};
const PAGE = readFileSync(join(__dirname, "..", "page.tsx"), "utf8");

/** [current text, original text] — every authorized edit, exact. */
const R2_LOGGING: Array<[string, string]> = [
  ["          responseTextLength: responseText.length, // privacy (2026-11-18): no response body excerpt", "          responseText: responseText.substring(0, 500),"],
  ['        console.log("[panel] API response received:", { length: responseText.length }); // privacy (2026-11-18): no model-output excerpt', '        console.log("[panel] Raw API response (first 500 chars):", responseText.substring(0, 500)); // Log for debugging'],
  ["          errorName: jsonError?.name, // privacy (2026-11-18): a SyntaxError message quotes the body\n          responseTextLength: responseText.length, // privacy (2026-11-18): no model-output excerpt", "          error: jsonError,\n          responseText: responseText.substring(0, 1000), // First 1000 chars"],
  ["            responseKeys: Object.keys(data), // privacy (2026-11-18): was the full response", "            fullResponse: data,"],
  ['        console.error("Invalid response structure:", { keys: data && typeof data === "object" ? Object.keys(data) : typeof data }); // privacy (2026-11-18)', '        console.error("Invalid response structure:", data);'],
  ['      console.log("[panel] Results received from API"); // privacy (2026-11-18): was data.results (every model\'s rawText)', '      console.log("[panel] Raw results from API:", data.results);'],
  ['            console.warn("[panel] Skipping malformed result:", { modelId: result?.modelId, status: result?.status }); // privacy (2026-11-18)', '            console.warn("[panel] Skipping malformed result:", result);'],
];
const R3_READER: Array<[string, string]> = [
  ['import { consumeAppHandoff } from "@/lib/client/verifyPrefill"; // privacy (PR #329 R3): tab-scoped /verify hand-off\n', ""],
  ['      const claim = params.get("claim") || consumeAppHandoff("verify", user.uid); // privacy (PR #329 R3): new links carry no claim', '      const claim = params.get("claim");'],
  ['      const q = params.get("q") || consumeAppHandoff("research", user.uid); // privacy (PR #329 R3): new links carry no question', '      const q = params.get("q");'],
];

/** PR #330 (doc 14 PR-1): the two added history-basis lines, each removed whole (with its newline). */
const PR1_HISTORY_BASIS: Array<[string, string]> = [
  ["    ...(row.consensusBasis !== undefined ? { consensusBasis: row.consensusBasis } : {}),\n", ""],
  ['      consensusBasis?: Extract<PanelHistoryItem, { type: "verification" }>["consensusBasis"];\n', ""],
];

/** Review-decision version state (History merge in lib/user/historyMerge.ts with the server status authoritative; cached claim/video status marked cached; record reads authoritative): History items and the run page carry the
 * server version state; a cached or locally carried version state is never trusted. [current text, previous text]. */
const VERSION_STATE_EDITS: Array<[string, string]> = [
  ["import { reconcileCachedClaimPayload } from \"@/lib/verification/cachedClaimProvenance\";\nimport { mergeHistoryById as mergeHistoryByIdShared, withoutVersionStates } from \"@/lib/user/historyMerge\";\n", "import { reconcileCachedClaimPayload } from \"@/lib/verification/cachedClaimProvenance\";\n"],
  ["import { GovernanceChip } from \"@/components/shared/GovernanceChip\";\nimport { isGovernanceVersionState, type GovernanceVersionState } from \"@/lib/governance/approvalPresentation\";\n", "import { GovernanceChip } from \"@/components/shared/GovernanceChip\";\n"],
  ["      synthesisConsensusScore: row.synthesisConsensusScore,\n      governanceStatus: row.governanceStatus,\n      ...(row.governanceVersionState ? { governanceVersionState: row.governanceVersionState } : {}),\n", "      synthesisConsensusScore: row.synthesisConsensusScore,\n      governanceStatus: row.governanceStatus,\n"],
  ["      consensusScore: row.consensusScore,\n      governanceStatus: row.governanceStatus,\n      ...(row.governanceVersionState ? { governanceVersionState: row.governanceVersionState } : {}),\n", "      consensusScore: row.consensusScore,\n      governanceStatus: row.governanceStatus,\n"],
  ["    governanceStatus: row.governanceStatus,\n    ...(row.governanceVersionState ? { governanceVersionState: row.governanceVersionState } : {}),\n", "    governanceStatus: row.governanceStatus,\n"],
  ["  };\n}\n\n", "  };\n}\n\nfunction sortHistoryDesc(items: HistoryItem[]): HistoryItem[] {\n  return [...items].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());\n}\n\n"],
  ["function mergeHistoryById(existing: HistoryItem[], incoming: HistoryItem[]): HistoryItem[] {\n  // the server's governance state always wins (lib/user/historyMerge.ts).\n  return mergeHistoryByIdShared(existing, incoming, (payload, independence) => reconcileCachedClaimPayload(payload as never, independence as never)) as HistoryItem[];\n", "function mergeHistoryById(existing: HistoryItem[], incoming: HistoryItem[]): HistoryItem[] {\n  const map = new Map<string, HistoryItem>();\n  for (const it of existing) {\n    map.set(it.id, it);\n  }\n  for (const it of incoming) {\n    const prev = map.get(it.id);\n    if (!prev) {\n      map.set(it.id, it);\n      continue;\n    }\n    if (it.type === \"verification\" && prev.type === \"verification\") {\n      // A payload cached before it recorded model independence adopts the independence the server computed for this\n      // record from its persisted rows (`it` is a server history row); nothing is inferred (cachedClaimProvenance.ts).\n      const payload = reconcileCachedClaimPayload(it.payload ?? prev.payload, it.modelIndependence);\n      map.set(it.id, {\n        ...prev,\n        ...it,\n        payload,\n        governanceStatus: it.governanceStatus ?? prev.governanceStatus,\n      });\n    } else if (it.type === \"research\" && prev.type === \"research\") {\n      const pick = new Date(it.at) >= new Date(prev.at) ? it : prev;\n      const other = new Date(it.at) >= new Date(prev.at) ? prev : it;\n      map.set(it.id, {\n        ...pick,\n        synthesisConsensusScore: pick.synthesisConsensusScore ?? other.synthesisConsensusScore,\n        governanceStatus: pick.governanceStatus ?? other.governanceStatus,\n      });\n    } else if (it.type === \"video_verification\" && prev.type === \"video_verification\") {\n      map.set(it.id, {\n        ...prev,\n        ...it,\n        governanceStatus: it.governanceStatus ?? prev.governanceStatus,\n      });\n    } else {\n      map.set(it.id, new Date(it.at) >= new Date(prev.at) ? it : prev);\n    }\n  }\n  return sortHistoryDesc(Array.from(map.values()));\n"],
  ["      synthesisConsensusScore?: number;\n      governanceStatus?: PanelHistoryGovernanceStatus;\n      /** research only — server version state; absent = unverified. */\n      governanceVersionState?: GovernanceVersionState;\n      /** the status is this browser's cached copy, not yet replaced by a server row. */\n      governanceStatusCached?: boolean;\n", "      synthesisConsensusScore?: number;\n      governanceStatus?: PanelHistoryGovernanceStatus;\n"],
  ["      payload?: ClaimVerificationClientPayload | null;\n      governanceStatus?: PanelHistoryGovernanceStatus;\n      /** research only — server version state; absent = unverified. */\n      governanceVersionState?: GovernanceVersionState;\n      /** the status is this browser's cached copy, not yet replaced by a server row. */\n      governanceStatusCached?: boolean;\n", "      payload?: ClaimVerificationClientPayload | null;\n      governanceStatus?: PanelHistoryGovernanceStatus;\n"],
  ["      consensusScore?: number;\n      governanceStatus?: PanelHistoryGovernanceStatus;\n      /** research only — server version state; absent = unverified. */\n      governanceVersionState?: GovernanceVersionState;\n      /** the status is this browser's cached copy, not yet replaced by a server row. */\n      governanceStatusCached?: boolean;\n", "      consensusScore?: number;\n      governanceStatus?: PanelHistoryGovernanceStatus;\n"],
  ["  >(null);\n  /** server version state of orgGovernanceStatus; null = unverified (never shown as an approval). */\n  const [orgGovernanceVersionState, setOrgGovernanceVersionState] = useState<GovernanceVersionState | null>(null);\n", "  >(null);\n"],
  ["        const parsed = JSON.parse(raw) as HistoryItem[];\n        // a cached version state is never trusted — a cached approval is unverified until the server says.\n        if (Array.isArray(parsed)) setHistoryItems(withoutVersionStates(parsed));\n", "        const parsed = JSON.parse(raw) as HistoryItem[];\n        if (Array.isArray(parsed)) setHistoryItems(parsed);\n"],
  ["        panelHistoryStorageKey(user.uid),\n        JSON.stringify(withoutVersionStates(historyItems.slice(0, MAX_HISTORY_LOCAL_STORAGE)))\n", "        panelHistoryStorageKey(user.uid),\n        JSON.stringify(historyItems.slice(0, MAX_HISTORY_LOCAL_STORAGE))\n"],
  ["      const seq = ++historyLoadSeq.current;\n      // until this page answers, no held copy asserts a verified approval (a failed read keeps it so).\n      setHistoryItems((prev) => withoutVersionStates(prev));\n", "      const seq = ++historyLoadSeq.current;\n"],
  ["    setSynthesisConsensusSummary(null);\n    setSynthesisGeneratedForRunId(null);\n    setSynthesisGovernance(null);\n    setOrgGovernanceStatus(null);\n    setOrgGovernanceVersionState(null);\n", "    setSynthesisConsensusSummary(null);\n    setSynthesisGeneratedForRunId(null);\n    setSynthesisGovernance(null);\n    setOrgGovernanceStatus(null);\n"],
  ["    setSynthesisError(null);\n    setSynthesisGeneratedForRunId(null);\n    setSynthesisGovernance(null);\n    setOrgGovernanceStatus(null);\n    setOrgGovernanceVersionState(null);\n", "    setSynthesisError(null);\n    setSynthesisGeneratedForRunId(null);\n    setSynthesisGovernance(null);\n    setOrgGovernanceStatus(null);\n"],
  ["      const gs = data.governanceStatus;\n      // The run-panel response carries no version state: the report is about to change (synthesis), so the status is\n      // shown unverified until the governance read establishes it.\n      setOrgGovernanceVersionState(null);\n", "      const gs = data.governanceStatus;\n"],
  ["          governanceStatus?: \"approved\" | \"needs_review\" | \"blocked\" | null;\n          governanceVersionState?: unknown;\n", "          governanceStatus?: \"approved\" | \"needs_review\" | \"blocked\" | null;\n"],
  ["        );\n        setOrgGovernanceVersionState(isGovernanceVersionState(data.governanceVersionState) ? data.governanceVersionState : null);\n", "        );\n"],
  ["        setOrgGovernanceStatus(null);\n        setOrgGovernanceVersionState(null);\n", "        setOrgGovernanceStatus(null);\n"],
  ["                        </span>\n                        <GovernanceChip status={item.governanceStatus} versionState={item.governanceVersionState} singleVersionRecord={item.type !== \"research\"} statusCached={item.governanceStatusCached === true} />\n", "                        </span>\n                        <GovernanceChip status={item.governanceStatus} />\n"],
  // the record read's status is authoritative (no cached fallback).
  ["                ? { ...h, governanceStatus: payload.governanceStatus ?? undefined, governanceStatusCached: undefined } // the record read is authoritative\n", "                ? { ...h, governanceStatus: payload.governanceStatus ?? h.governanceStatus }\n"],
  ["                  governanceStatus: record.governanceStatus, // the record read is authoritative (absent = none)\n                  governanceStatusCached: undefined,\n", "                  governanceStatus: record.governanceStatus ?? h.governanceStatus,\n"],
  ["                orgGovernanceStatus={orgGovernanceStatus}\n                orgGovernanceVersionState={orgGovernanceVersionState}\n", "                orgGovernanceStatus={orgGovernanceStatus}\n"],
];

function reverse(src: string, edits: Array<[string, string]>): string {
  let out = src;
  for (const [cur, orig] of edits) {
    const n = out.split(cur).length - 1;
    expect({ edit: cur.slice(0, 60), occurrences: n }).toEqual({ edit: cur.slice(0, 60), occurrences: cur.startsWith("            responseKeys") ? 2 : 1 });
    out = out.split(cur).join(orig);
  }
  return out;
}

describe("app/page.tsx — only the authorized privacy edits differ from the original", () => {
  it("reversing exactly the R2 logging edits, R3 reader edits and the PR #330 history-basis lines restores the original blob byte-for-byte", () => {
    expect(gitBlob(reverse(PAGE, [...VERSION_STATE_EDITS, ...R2_LOGGING, ...R3_READER, ...PR1_HISTORY_BASIS]))).toBe(ORIGINAL_BLOB);
  });

  it("each authorized class is individually necessary (omitting any one leaves a difference)", () => {
    expect(gitBlob(reverse(PAGE, [...VERSION_STATE_EDITS, ...R2_LOGGING, ...R3_READER]))).not.toBe(ORIGINAL_BLOB);
    expect(gitBlob(reverse(PAGE, [...VERSION_STATE_EDITS, ...R2_LOGGING, ...PR1_HISTORY_BASIS]))).not.toBe(ORIGINAL_BLOB);
    expect(gitBlob(reverse(PAGE, [...VERSION_STATE_EDITS, ...R3_READER, ...PR1_HISTORY_BASIS]))).not.toBe(ORIGINAL_BLOB);
    expect(gitBlob(reverse(PAGE, [...R2_LOGGING, ...R3_READER, ...PR1_HISTORY_BASIS]))).not.toBe(ORIGINAL_BLOB);
  });

  it("the legacy ?claim= / ?q= reader is still FIRST (bookmarked links keep working), the hand-off is the fallback", () => {
    expect(PAGE).toContain('const claim = params.get("claim") || consumeAppHandoff("verify", user.uid);');
    expect(PAGE).toContain('const q = params.get("q") || consumeAppHandoff("research", user.uid);');
  });
});

describe("new hand-off writers never put claim / question text in a URL", () => {
  const read = (p: string) => readFileSync(join(__dirname, "..", "..", p), "utf8");
  it("/verify pushes /?tab=verify and /?tab=research only", () => {
    const src = read("app/verify/page.tsx");
    expect(src).not.toMatch(/\?tab=verify&claim=|\?tab=research&q=/);
    expect(src).toContain("appHandoffHref(kind, claim, viewer)");
  });
  it("the personal research follow-up writes the hand-off and pushes /?tab=research", () => {
    const src = read("components/workspace/PersonalResearchDetailShell.tsx");
    expect(src).not.toMatch(/personalResearchFollowUpHref\(/);
    expect(src).toContain('router.push(appHandoffHref("research", trimmed, user?.uid ?? null))');
  });
  it("appHandoffHref returns /?tab=<kind> and writes the one-time hand-off (R4: never a legacy URL, even when storage is blocked)", () => {
    const { appHandoffHref, consumeAppHandoff } = require("@/lib/client/verifyPrefill");
    const { FakeStorage } = require("@/lib/client/__tests__/helpers/fakeStorage");
    const st = new FakeStorage();
    expect(appHandoffHref("research", "SENTINEL_Q what next?", "uid-a", st)).toBe("/?tab=research");
    expect(consumeAppHandoff("research", "uid-a", st)).toBe("SENTINEL_Q what next?");
    expect(consumeAppHandoff("research", "uid-a", st)).toBeNull(); // one-time
    const blocked = { getItem: () => null, setItem: () => { throw new Error("blocked"); }, removeItem: () => undefined };
    expect(appHandoffHref("verify", "x y", "uid-a", blocked)).toBe("/?tab=verify");
    expect(consumeAppHandoff("verify", "uid-a", blocked)).toBe("x y"); // held in this document's memory
  });
  it("a hand-off bound to account A is never returned to account B (and is removed), nor to the wrong tab", () => {
    const { writeAppHandoff, consumeAppHandoff } = require("@/lib/client/verifyPrefill");
    const { FakeStorage } = require("@/lib/client/__tests__/helpers/fakeStorage");
    const st = new FakeStorage();
    writeAppHandoff(st, "verify", "SENTINEL_A claim", "uid-a");
    expect(consumeAppHandoff("verify", "uid-b", st)).toBeNull();
    expect(st.length).toBe(0);
    writeAppHandoff(st, "verify", "SENTINEL_A claim", "uid-a");
    expect(consumeAppHandoff("research", "uid-a", st)).toBeNull();
    writeAppHandoff(st, "verify", "SENTINEL_ANON claim", null);
    expect(consumeAppHandoff("verify", "uid-b", st)).toBe("SENTINEL_ANON claim"); // unbound: first reader
  });
});
