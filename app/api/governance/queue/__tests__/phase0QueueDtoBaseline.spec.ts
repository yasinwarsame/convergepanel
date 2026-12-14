/**
 * Phase 0 compatibility restoration — L15 DTO equality (inventory v3.4 H-13, row L15; owner ruling O14 = A, 2026-11-08).
 *
 * The governance-queue DTO (`GET /api/governance/queue`) must equal the 35933c8 DTO on every 35933c8 key — including the
 * known-wrong "(others disagree)" line on unanimous claim rows (O14 = A; corrected later at render time by track C-b) —
 * and may carry ONLY the four additive keys `consensusWithheld`, `modelIndependence`, `qualifiedDisagreements` and
 * `singleModelAssessment`, each equal to the b894828 value (the executing-model presentation is kept).
 *
 * The REAL route handler runs over 19 named research / claim / video fixtures (the O-5q and QUEUE23 grids) and 61 seeded
 * rows (2–5 slots; ok / DeepSeek-substituted / provider-less substitutes / failed / parse_error slots; string, object
 * and legacy keyDisagreements items; unanimous, split and single-answer claims; selectedModels without rows; videos with
 * duplicate or missing ids), read page by page.
 *
 * Oracle (fixtures/phase0QueueDto.golden.json): THIS file run unchanged in git-archive exports of 35933c8 (`base`) and
 * b894828 (`presentation`) with PHASE0_GOLDEN_OUT set — never computed from the code under test.
 */
process.env.TZ = "UTC";
jest.mock("@/lib/logger", () => ({ logger: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} } }));
const mockedResolveGovernanceRequestUser = jest.fn();
jest.mock("@/lib/governance/authCheck", () => ({ resolveGovernanceRequestUser: (...a: any[]) => mockedResolveGovernanceRequestUser(...a) }));
const mockedResolveVisibleUserIds = jest.fn();
jest.mock("@/lib/governance/governanceVisibleUserIds", () => ({
  resolveGovernanceVisibleUserIdsCached: (...a: any[]) => mockedResolveVisibleUserIds(...a),
  runOwnerVisibleInGovernance: () => true,
  governanceQueuePlanForbiddenResponse: () => new Response(null, { status: 403 }),
}));
const docsBy: Record<string, Array<{ id: string; data: Record<string, unknown> }>> = { runs: [], verifications: [], videoVerifications: [] };
function chain(name: string): any {
  const snap = () => ({
    docs: (docsBy[name] ?? []).map((r) => ({ id: r.id, data: () => r.data, exists: true })),
    size: (docsBy[name] ?? []).length,
    empty: (docsBy[name] ?? []).length === 0,
  });
  const c: any = {};
  for (const m of ["where", "orderBy", "limit", "select", "offset", "startAfter"]) c[m] = () => c;
  c.get = async () => snap();
  c.count = () => ({ get: async () => ({ data: () => ({ count: (docsBy[name] ?? []).length }) }) });
  c.doc = (id: string) => ({
    __ref: { name, id },
    get: async () => {
      const d = (docsBy[name] ?? []).find((x) => x.id === id);
      return { exists: !!d, id, data: () => d?.data };
    },
  });
  return c;
}
const mockAdminDb: any = {
  collection: (name: string) => chain(name),
  // Full-document reads (the queue's review-content binding re-reads each listed research row) resolve to the seeded
  // document; any other batched read (owner profiles) stays absent, as before.
  getAll: async (...refs: any[]) =>
    refs.map((r) => {
      const d = r?.__ref ? (docsBy[r.__ref.name] ?? []).find((x) => x.id === r.__ref.id) : undefined;
      return { exists: !!d, id: r?.__ref?.id, data: () => d?.data };
    }),
};
jest.mock("@/lib/firebase/admin", () => ({ adminDb: mockAdminDb }));
jest.mock("@/lib/firestore/workspaces", () => ({ getWorkspace: async () => ({ status: "not_found" }) }));
jest.mock("@/lib/env", () => ({ WORKSPACES_ENABLED: true, ADMIN_EMAILS: "" }));

import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/governance/queue/route";
import { legacyDecisionEligibility } from "@/lib/governance/legacyReviewBinding";

const GOLDEN = join(__dirname, "fixtures", "phase0QueueDto.golden.json");
const ADDITIVE = ["consensusWithheld", "modelIndependence", "qualifiedDisagreements", "singleModelAssessment"] as const;
/**
 * Additive review-binding fields: research rows also carry `reviewContent` — the server-computed
 * reference of the report version the row was built from, submitted with a review decision and re-verified by the review
 * route — and `reviewBinding`, the recorded decision's binding state. They are excluded from the 35933c8 equality checks
 * only; every 35933c8 key is still compared, and the four additive keys are still checked against b894828.
 */
// Review-decision binding keys: reviewContent / reviewBinding (review version binding) and governanceReasonsBinding
// (policy-reasons version binding).
const REVIEW_BINDING_KEYS = ["reviewContent", "reviewBinding", "governanceReasonsBinding"] as const;
const EXEMPT = [...ADDITIVE, ...REVIEW_BINDING_KEYS] as readonly string[];

/**
 * Doc 14 PR-1, R4 owner rulings (2026-11-18; owner authorization for presentation-only edits to this route, MAJOR-1):
 * a CLAIM row with an answering slot that is not its own model — substituted, or recording a provider other than the
 * slot family's own — has its agreement / disagreement lines rebuilt on the shared statement basis, its model rows
 * labelled by executing identity (additive `modelVerdicts[].label`) and its score basis marked (additive
 * `consensusBasis`). For exactly those rows (identified HERE from the fixture documents, never from the code under
 * test) the R4 keys are excluded from the 35933c8 / b894828 equality — their wording is checked by the closed-world
 * inventory (lib/verification/__tests__/claimStatementInventoryGov*.spec.tsx) — and every OTHER key must still equal the
 * golden. Every other row (research, video, all-own claim rows) must equal the golden exactly, as before.
 */
const R4_LINE_KEYS = ["agreementPoints", "agreementSummary", "disagreementPoints", "dissentSummary", "disagreements", "qualifiedDisagreements", "singleModelAssessment"];
const R4_OWN: Record<string, string> = { chatgpt: "openai", claude: "anthropic", gemini: "google", grok: "xai", perplexity: "perplexity" };
function r4ClaimRow(id: string): boolean {
  if (!id.startsWith("verifications:")) return false;
  const doc = docsBy.verifications.find((d) => `verifications:${d.id}` === id);
  const mr = doc?.data.modelResults;
  return Array.isArray(mr) && mr.some((r) => r && typeof r === "object" && (r as any).status === "ok" && ((r as any).substituted === true || (r as any).provider !== R4_OWN[String((r as any).modelId)]));
}
function withoutR4(id: string, dto: Record<string, unknown>): Record<string, unknown> {
  if (!r4ClaimRow(id)) return dto;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(dto)) {
    if (R4_LINE_KEYS.includes(k) || k === "consensusBasis") continue;
    out[k] = k === "modelVerdicts" && Array.isArray(v) ? v.map((m) => Object.fromEntries(Object.entries(m as object).filter(([mk]) => mk !== "label"))) : v;
  }
  return out;
}

let stamp = 0;
const at = () => new Date(Date.parse("2026-11-01T12:00:00Z") - ++stamp * 60_000);
const pm = (modelId: string, status: string, extra: Record<string, unknown> = {}) => ({ modelId, status, rawTextTruncated: `${modelId} text`, ...extra });
const sub = (id: string, provider?: string) => pm(id, "substituted", { ...(provider ? { provider } : {}), substitutedFrom: id });
const DIS = (a: string, b: string, topic: string) => ({ topic, whyTheyDiffer: "w", positionsByModel: { [a]: "x", [b]: "y" } });
const research = (id: string, perModel: unknown[] | undefined, disagreements: unknown[], extra: Record<string, unknown> = {}) => ({
  id,
  data: {
    userId: "owner-a",
    question: id,
    governanceStatus: "needs_review",
    governanceReasons: ["r1"],
    createdAt: at(),
    synthesisConsensusSummary: { overallConsensusScore: 90, lowEvidenceClaims: 0, aggregateSupportRatio: 1 },
    policyConsensusSummary: { evidenceQuality: "strong" },
    synthesizedStructuredReport: { executiveSummary: "s", keyFindings: [{ claim: "k1" }], disagreements },
    ...(perModel ? { runDocument: { perModel } } : {}),
    ...extra,
  },
});
const claimRow = (modelId: string, status: string, verdict: string, extra: Record<string, unknown> = {}) => ({
  modelId,
  status,
  verdict,
  confidence: "high",
  summary: `${modelId} says ${verdict}`,
  correctParts: [],
  incorrectParts: [],
  ...extra,
});
const claim = (id: string, modelResults: unknown[], selected?: string[], owner = "owner-a") => ({
  id,
  data: {
    userId: owner,
    claim: id,
    governanceStatus: "needs_review",
    governanceReasons: ["r1"],
    timestamp: at(),
    consensusScore: 80,
    evidenceQuality: "moderate",
    verdict: "accurate",
    modelResults,
    selectedModels: selected ?? (modelResults as any[]).map((r) => r.modelId),
  },
});
const video = (id: string, modelResults: unknown[] | undefined, owner = "owner-a") => ({
  id,
  data: {
    type: "video_verification",
    userId: owner,
    fileName: id,
    governanceStatus: "needs_review",
    governanceReasons: ["r1"],
    timestamp: at(),
    consensusScore: 85,
    evidenceQuality: "strong",
    verdict: "authentic",
    ...(modelResults ? { modelResults } : {}),
  },
});

const IDS = ["chatgpt", "claude", "gemini", "grok", "perplexity"];
function seeded(n: number) {
  let s = 26110801;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];
  const runs: any[] = [];
  const vers: any[] = [];
  const vids: any[] = [];
  for (let i = 0; i < n; i++) {
    const kind = i % 3;
    const k = 2 + Math.floor(rnd() * 4);
    const slots = IDS.slice(0, k);
    if (kind === 0) {
      const perModel = slots.map((m) => {
        const r = rnd();
        return r < 0.35 ? pm(m, "ok", { provider: m }) : r < 0.6 ? sub(m, "deepseek") : r < 0.7 ? sub(m) : r < 0.8 ? pm(m, "ok") : pm(m, "failed", { rawTextTruncated: "" });
      });
      const nd = Math.floor(rnd() * 5);
      const dis = Array.from({ length: nd }, (_, j) => {
        const r = rnd();
        if (r < 0.2) return `Point ${i}.${j}: models differ`;
        const a = pick(slots);
        const b = pick(slots);
        return r < 0.85 ? DIS(a, b, `Topic ${i}.${j}`) : { topic: `Legacy ${i}.${j}`, summary: "s", models: [a, b] };
      });
      const extra: Record<string, unknown> = rnd() < 0.3 ? { structuredSynthesis: { keyFindings: [`Finding ${i}`], disagreements: dis } } : {};
      if (rnd() < 0.15) extra.synthesizedReportV2 = { keyDisagreements: [{ topic: `KD ${i}`, summary: "kd" }] };
      runs.push(research(`G-R${i}`, rnd() < 0.1 ? undefined : perModel, dis, extra));
    } else if (kind === 1) {
      const rowsC = slots.map((m) => {
        const r = rnd();
        const status = r < 0.7 ? "ok" : r < 0.85 ? "failed" : "parse_error";
        const verdict = status === "ok" ? pick(["accurate", "inaccurate", "partially_accurate", "accurate"]) : "";
        const extra: Record<string, unknown> = {};
        if (rnd() < 0.25) Object.assign(extra, { substituted: true, ...(rnd() < 0.7 ? { provider: "deepseek" } : {}) });
        if (rnd() < 0.3) extra.incorrectParts = [`The claim overstates figure ${i} by a wide and documented margin across sources.`];
        if (rnd() < 0.3) extra.correctParts = [`Part ${i} is right`];
        return claimRow(m, status, verdict, extra);
      });
      const selected = rnd() < 0.2 ? [...slots, "perplexity"] : undefined;
      vers.push(claim(`G-C${i}`, rowsC, selected));
    } else {
      const vslots = ["gemini", "gpt4o", "claude"].slice(0, 1 + Math.floor(rnd() * 3));
      const rowsV = vslots.map((m) => {
        const r = rnd();
        return r < 0.7 ? { modelId: m, status: "ok", verdict: pick(["authentic", "likely_manipulated", "manipulated"]) } : { modelId: m, status: "failed" };
      });
      if (rnd() < 0.15) rowsV.push({ ...rowsV[0] });
      vids.push(video(`G-V${i}`, rnd() < 0.08 ? undefined : rowsV));
    }
  }
  return { runs, vers, vids };
}

function grid() {
  stamp = 0;
  const ind5 = IDS.map((m) => pm(m, "ok", { provider: m }));
  const g = seeded(61);
  docsBy.runs = [
    research("R-IND", ind5, [DIS("chatgpt", "claude", "Topic A")]),
    research("R-FC", ["chatgpt", "claude", "gemini"].map((m) => sub(m, "deepseek")), [DIS("chatgpt", "claude", "Topic A")]),
    research("R-PC", [sub("chatgpt", "deepseek"), sub("claude", "deepseek"), pm("gemini", "ok", { provider: "gemini" }), pm("grok", "ok", { provider: "grok" })], [
      DIS("chatgpt", "claude", "Topic same-exec"),
      DIS("gemini", "grok", "Topic genuine"),
    ]),
    research("R-UV", [pm("chatgpt", "ok"), sub("claude"), pm("gemini", "ok")], [DIS("chatgpt", "claude", "Topic A")]),
    research("R-NOROWS", undefined, [DIS("chatgpt", "claude", "Topic A")]),
    { ...research("R-B-IND", ind5, [DIS("chatgpt", "claude", "Topic B")]), data: { ...research("R-B-IND", ind5, [DIS("chatgpt", "claude", "Topic B")]).data, userId: "owner-b" } },
    research("R-CAP", [sub("chatgpt", "deepseek"), sub("claude", "deepseek"), pm("grok", "ok", { provider: "grok" })], [
      ...[1, 2, 3, 4].map((i) => DIS("chatgpt", "claude", `Same ${i}`)),
      DIS("chatgpt", "grok", "Genuine"),
    ]),
    ...g.runs,
  ];
  docsBy.verifications = [
    claim("C-IND-agree2", [claimRow("chatgpt", "ok", "accurate"), claimRow("claude", "ok", "accurate")]),
    claim("C-IND-split", [claimRow("chatgpt", "ok", "accurate"), claimRow("claude", "ok", "accurate"), claimRow("gemini", "ok", "accurate"), claimRow("grok", "ok", "inaccurate")]),
    claim("C-ONE", [claimRow("chatgpt", "ok", "accurate"), claimRow("claude", "failed", "")]),
    claim("C-REAL3", [claimRow("chatgpt", "ok", "accurate"), claimRow("claude", "ok", "accurate"), claimRow("gemini", "ok", "accurate")]),
    claim("C-SUBNONE", [claimRow("chatgpt", "ok", "accurate"), claimRow("claude", "ok", "accurate"), claimRow("gemini", "ok", "accurate", { substituted: true })]),
    claim("C-SUBMIX", [claimRow("chatgpt", "ok", "accurate"), claimRow("claude", "ok", "accurate", { substituted: true, provider: "deepseek" }), claimRow("gemini", "ok", "accurate", { substituted: true })]),
    claim("C-SUBUNK", [claimRow("chatgpt", "ok", "accurate"), claimRow("claude", "ok", "accurate"), claimRow("gemini", "ok", "accurate", { substituted: true, provider: "unknown" })]),
    claim("C-B-IND", [claimRow("chatgpt", "ok", "accurate"), claimRow("claude", "ok", "accurate")], undefined, "owner-b"),
    claim("C-SUBREC", [claimRow("chatgpt", "ok", "accurate"), claimRow("claude", "ok", "accurate"), claimRow("gemini", "ok", "accurate", { substituted: true, provider: "deepseek" })]),
    ...g.vers,
  ];
  docsBy.videoVerifications = [
    video("V-IND", [{ modelId: "gemini", status: "ok", verdict: "authentic" }, { modelId: "gpt4o", status: "ok", verdict: "authentic" }, { modelId: "claude", status: "ok", verdict: "manipulated" }]),
    video("V-ONE", [{ modelId: "gemini", status: "ok", verdict: "authentic" }, { modelId: "gpt4o", status: "failed" }, { modelId: "claude", status: "failed" }]),
    video("V-SUB", [{ modelId: "gemini", status: "ok", verdict: "authentic" }, { modelId: "gpt4o", status: "ok", verdict: "authentic" }, { modelId: "claude", status: "substituted", verdict: "authentic" }]),
    ...g.vids,
  ];
}

async function readAll(): Promise<Record<string, Record<string, unknown>>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (let offset = 0; offset < 400; offset += 50) {
    const res = await GET(new NextRequest(`http://localhost/api/governance/queue?status=all&runType=all&limit=50&offset=${offset}`));
    expect(res.status).toBe(200);
    const json: any = await res.json();
    const runs: any[] = json.runs ?? [];
    for (const r of runs) out[`${r.collection}:${r.runId}`] = JSON.parse(JSON.stringify(r));
    if (runs.length < 50) break;
  }
  return out;
}

describe("L15: GET /api/governance/queue — Phase 0 DTO equals 35933c8 on every 35933c8 key; four additive keys only", () => {
  let rows: Record<string, Record<string, unknown>>;
  let golden: { base: typeof rows; presentation: typeof rows } | null = null;
  beforeAll(async () => {
    jest.useFakeTimers({
      now: new Date("2026-11-03T00:00:00.000Z"),
      doNotFake: ["hrtime", "nextTick", "performance", "queueMicrotask", "setImmediate", "clearImmediate", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
    });
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    mockedResolveGovernanceRequestUser.mockResolvedValue({ ok: true, uid: "reviewer-uid", email: "reviewer@test.com" });
    mockedResolveVisibleUserIds.mockResolvedValue({ ok: true, visibleUserIds: null, isSupportAdmin: true, queueScope: "admin_global" });
    grid();
    rows = await readAll();
    jest.useRealTimers();
    if (!process.env.PHASE0_GOLDEN_OUT && existsSync(GOLDEN)) golden = JSON.parse(readFileSync(GOLDEN, "utf8"));
  });

  it("reads all 80 rows (research, claim, video)", () => {
    if (process.env.PHASE0_GOLDEN_OUT) {
      writeFileSync(process.env.PHASE0_GOLDEN_OUT, JSON.stringify(rows, null, 1));
      return;
    }
    expect(Object.keys(rows)).toHaveLength(80);
    expect(golden).not.toBeNull();
    expect(Object.keys(rows).sort()).toEqual(Object.keys(golden!.base).sort());
  });

  it("DTO minus the additive keys == the 35933c8 DTO (every row, every key)", () => {
    if (process.env.PHASE0_GOLDEN_OUT) return;
    for (const [id, dto] of Object.entries(rows)) {
      const base = withoutR4(id, Object.fromEntries(Object.entries(dto).filter(([k]) => !EXEMPT.includes(k))));
      expect([id, base]).toEqual([id, withoutR4(id, golden!.base[id])]);
    }
  });

  it("no key outside the 35933c8 key set except the four additive keys", () => {
    if (process.env.PHASE0_GOLDEN_OUT) return;
    for (const [id, dto] of Object.entries(rows)) {
      for (const k of Object.keys(withoutR4(id, dto))) if (!(k in golden!.base[id])) expect([id, EXEMPT.includes(k) ? "additive" : k]).toEqual([id, "additive"]);
    }
  });

  it("the review-binding keys appear on research rows only, with a well-formed reference", () => {
    if (process.env.PHASE0_GOLDEN_OUT) return;
    let research = 0;
    let referenced = 0;
    let undecidable = 0;
    for (const [id, dto] of Object.entries(rows)) {
      if (id.startsWith("runs:")) {
        research++;
        const doc = docsBy.runs.find((d) => `runs:${d.id}` === id)!.data;
        const ref = (dto as any).reviewContent;
        // A reference exists exactly for a report that can take a decision (legacyDecisionEligibility); otherwise null.
        if (legacyDecisionEligibility(doc).ok) {
          referenced++;
          expect([id, ref?.profile, /^[0-9a-f]{64}$/.test(ref?.digest ?? "")]).toEqual([id, "rrc-v1/legacy-review", true]);
        } else {
          undecidable++;
          expect([id, ref]).toEqual([id, null]);
        }
        expect([id, typeof (dto as any).reviewBinding]).toEqual([id, "string"]);
        expect([id, ["current", "earlier_version", "unknown"].includes((dto as any).governanceReasonsBinding)]).toEqual([id, true]);
      } else {
        for (const k of REVIEW_BINDING_KEYS) expect([id, k in (dto as object)]).toEqual([id, false]);
      }
    }
    expect(research).toBeGreaterThan(0);
    // The golden grid has no synthesized reports, so every row here is undecidable; the referenced case is covered by
    // reviewContentReference.spec.ts (same route).
    expect([research, referenced + undecidable]).toEqual([research, research]);
  });

  it("each additive key equals the b894828 value (executing-model presentation kept)", () => {
    if (process.env.PHASE0_GOLDEN_OUT) return;
    let present = 0;
    for (const [id, dto] of Object.entries(rows)) {
      for (const k of ADDITIVE) {
        if (dto[k] !== undefined) present++;
        if (r4ClaimRow(id) && R4_LINE_KEYS.includes(k)) continue;
        expect([id, k, dto[k]]).toEqual([id, k, golden!.presentation[id][k]]);
      }
    }
    expect(present).toBeGreaterThan(60);
  });

  it("R4: the exemption is narrow — it covers only claim rows with a substituted / other-provider answering slot, and those rows differ only in R4 keys", () => {
    if (process.env.PHASE0_GOLDEN_OUT) return;
    const exempt = Object.keys(rows).filter(r4ClaimRow);
    expect(exempt.length).toBeGreaterThan(0);
    expect(exempt.length).toBeLessThan(Object.keys(rows).filter((id) => id.startsWith("verifications:")).length);
    for (const [id, dto] of Object.entries(rows)) {
      if (r4ClaimRow(id)) continue;
      expect([id, "consensusBasis" in dto, JSON.stringify(dto.modelVerdicts ?? []).includes('"label"')]).toEqual([id, false, false]);
    }
  });

  it("O14 = A: the unanimous claim row carries the 35933c8 '(others disagree)' line", () => {
    if (process.env.PHASE0_GOLDEN_OUT) return;
    expect(rows["verifications:C-IND-agree2"].disagreementPoints).toEqual(["ChatGPT, Claude rated as accurate (others disagree)"]);
  });
});
