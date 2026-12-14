/**
 * Governance review queue: list runs / verifications by governance status.
 *
 * Scoped by resolveGovernanceVisibleUserIds: assigners-only, empty (no assigners), or null (admin global).
 * Queries use userId + orderBy for scoped users; admin uses recent global reads with in-memory filters.
 * (existing indexes); governance status and a 7-day lookback are filtered in memory
 * (avoids extra composite indexes for range + in + orderBy).
 *
 * Roadmap 4.2b — the PENDING queue (`status=needs_review`, assigners scope) is
 * the exception and is complete: see `loadPendingStagedForOwners`. The 7-day
 * lookback and the bounded fetches above still apply to approved/blocked/all
 * history and to the (intentionally unused) admin_global scope.
 */

import { NextRequest, NextResponse } from "next/server";
import type { Query, QueryDocumentSnapshot } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase/admin";
import { isWorkspaceBoundVerificationArtifact } from "@/lib/verification/verificationArtifactScope";
import {
  governanceInputFromResearchRun,
  governanceInputFromVerificationDoc,
  researchConsensusScoreFromRunDoc,
} from "@/lib/governance/governanceInputFromDocs";
import { runModelFamilyName } from "@/lib/panel/runModelIdentity";
import {
  consensusScoreWithheldReason,
  type ConsensusScoreWithheldReason,
  type StoredConsensusIndependence,
} from "@/lib/panel/independentVoices";
import { storedVerificationConsensusIndependence } from "@/lib/panel/storedVerificationIndependence";
import { buildQueueVerificationAgreement } from "@/lib/governance/queueVerificationAgreement";
import {
  classifyStoredDisagreement,
  storedRunIndependenceContext,
  type QualifiedDisagreementBasis,
  type StoredRunIndependenceContext,
} from "@/lib/panel/storedDisagreementIndependence";
import { buildAgreementDisagreementDigest } from "@/lib/verification/agreementDigest";
import { claimQueuePresentation } from "@/lib/verification/claimQueuePresentation";
import { governanceAdminListShapeForLog } from "@/lib/admin/config";
import {
  governanceQueuePlanForbiddenResponse,
  resolveGovernanceVisibleUserIdsCached,
} from "@/lib/governance/governanceVisibleUserIds";
import { resolveGovernanceRequestUser } from "@/lib/governance/authCheck";
import { governanceAuthDenialResponse } from "@/lib/governance/governanceAuthDenial";
import { createRunWorkspaceIntegrityBatch } from "@/lib/workspaces/runWorkspaceIntegrityBatch";
import { logger } from "@/lib/logger";
import { legacyDecisionEligibility, legacyPolicyReasonsBinding, legacyReviewBinding, legacyReviewedContent, type LegacyPolicyReasonsBinding, type LegacyReviewBinding, type LegacyReviewedContent, legacyDecisionVersionState, type GovernanceVersionState } from "@/lib/governance/legacyReviewBinding";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Only runs / verifications newer than this are included in the merged queue. */
const QUEUE_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

/** Field projection for queue reads (avoids pulling full panel payloads). */
const RUN_QUEUE_FIELDS = [
  "userId",
  "createdAt",
  "userEmail",
  "question",
  "query",
  "consensusSummary",
  "governanceStatus",
  "governanceReasons",
  "governanceReviewedBy",
  "governanceReviewedAt",
  "governanceReviewComment",
  "consensusScore",
  "synthesisConsensusSummary",
  "policyConsensusSummary",
  "sourceBacked",
  "missingSourcesCount",
  "runDocument.perModel",
  "resultsCompact.perModel",
  "governanceMeta",
  "synthesizedStructuredReport",
  "synthesizedReportV2",
  "structuredSynthesis",
  "synthesis",
  // Phase 4B — required so Layer-A integrity validation can see whether a
  // staged row actually carries a Workspace association at all.
  "workspaceId",
] as const;

const VER_QUEUE_FIELDS = [
  "userId",
  "uid",
  "type",
  "userEmail",
  "claim",
  "question",
  "timestamp",
  "createdAt",
  "verifiedAt",
  "governanceStatus",
  "governanceReasons",
  "governanceReviewedBy",
  "governanceReviewedAt",
  "governanceReviewComment",
  "consensusScore",
  "evidenceQuality",
  "verdict",
  "sourceBacked",
  "missingSourcesCount",
  "governanceMeta",
  "modelResults",
  // Requested models: a requested model with no stored row makes independent-model coverage unverified
  // (lib/panel/storedVerificationIndependence.ts).
  "selectedModels",
  // TEAM-VERIFICATION-PARITY-R1 — projected so the structural scope rule can
  // see a Workspace-bound row at all; without it every row looks Personal.
  "workspaceId",
] as const;

const VIDEO_QUEUE_FIELDS = [
  "userId",
  "userEmail",
  "fileName",
  "type",
  "timestamp",
  "governanceStatus",
  "governanceReasons",
  "governanceReviewedBy",
  "governanceReviewedAt",
  "governanceReviewComment",
  "consensusScore",
  "evidenceQuality",
  "verdict",
  "governanceMeta",
  "metadata",
  "modelResults",
  // TEAM-VERIFICATION-PARITY-R1 — see VER_QUEUE_FIELDS.
  "workspaceId",
] as const;

function firestoreMillis(value: unknown): number {
  if (value && typeof value === "object" && "toMillis" in value && typeof (value as { toMillis: () => number }).toMillis === "function") {
    return (value as { toMillis: () => number }).toMillis();
  }
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") {
    const t = Date.parse(value);
    return Number.isNaN(t) ? 0 : t;
  }
  if (typeof value === "number" && !Number.isNaN(value)) return value;
  return 0;
}

function truncate(s: string, max: number): string {
  const t = s.trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

type GovernanceStatus = "approved" | "needs_review" | "blocked";

type QueueModelVerdictRow = {
  modelId: string;
  /**
   * Claim rows, ADDITIVE (owner ruling 2026-11-18 R4): the slot's validated executing identity when it is not the bare
   * slot family ("DeepSeek (substituting ChatGPT)", "ChatGPT slot (executing model not identified)"). Absent → the
   * family name is the executing model (or no provider was ever recorded).
   */
  label?: string;
  verdict: string;
  confidence: string;
  /** Short excerpt from the model’s written rationale (capped server-side). */
  summary?: string;
};

type QueueQualifiedDisagreement = { text: string; basis: QualifiedDisagreementBasis };

type RunSummary = {
  runId: string;
  collection: "runs" | "verifications" | "videoVerifications";
  runType: "research" | "verification" | "video";
  question: string;
  consensusScore: number | null;
  evidenceQuality: string | null;
  /**
   * Research, claim-verification and video rows: present when the stored per-model rows reduce to fewer than two
   * independent executing models, or record no (or incomplete) execution identity. Additive presentation metadata
   * only: `consensusScore` / `evidenceQuality` keep the stored values (the governance-queue DTO is unchanged), and the
   * dashboard shows this reason instead of the number. The governance evaluation input and the stored run are unchanged.
   */
  consensusWithheld?: ConsensusScoreWithheldReason;
  /**
   * Claim rows, ADDITIVE (R4): "slot_responses" when the presented score's answering slots are not each a distinct
   * identified executing model — the dashboard then qualifies the score (not independent corroboration).
   */
  consensusBasis?: "slot_responses";
  governanceStatus: GovernanceStatus;
  governanceReasons: string[];
  modelHealth: { ok: number; substituted: number; failed: number };
  verificationVerdict?: string;
  /** Per-model claim verification outcomes (lightweight). */
  modelVerdicts?: QueueModelVerdictRow[];
  agreementSummary?: string;
  dissentSummary?: string;
  /** Key disagreement bullets (research synthesis and/or claim digest). */
  disagreements?: string[];
  /** Claim verification: high-level agreement lines derived from verdict counts. */
  agreementPoints?: string[];
  /** Claim verification: minority-verdict lines; research: synthesis disagreement bullets. */
  disagreementPoints?: string[];
  /** Claim verification: merged correct-part snippets across models. */
  correctParts?: string[];
  /** Claim verification: merged incorrect-part snippets across models. */
  incorrectParts?: string[];
  /** Research: short key finding lines from stored synthesis when available. */
  keyFindings?: string[];
  /**
   * Research / claim / video: stored signals that are NOT agreement or disagreement between independent executing
   * models, each with the reason (lib/panel/storedDisagreementIndependence.ts). Additive: `disagreements` /
   * `disagreementPoints` keep every stored line; a renderer lists these separately instead.
   */
  qualifiedDisagreements?: QueueQualifiedDisagreement[];
  /** Research / claim / video verification: present when the stored per-model rows do not prove ≥ 2 independent executing models. */
  modelIndependence?: Exclude<StoredConsensusIndependence, "independent">;
  /**
   * Claim / video verification: fewer than two independent executing models answered — the verdict as ONE model's
   * assessment (never "1/1 models say …"). Additive presentation metadata.
   */
  singleModelAssessment?: string;
  /** Short rationale line for claim verdict (first model summary). */
  claimVerdictSummary?: string;
  createdAt: string;
  userId: string;
  userEmail: string;
  /** When the run owner assigned the current viewer as reviewer (from owner user doc). */
  ownerAssignedReviewerAt?: string;
  governanceReviewedBy?: string;
  governanceReviewedAt?: string;
  governanceReviewComment?: string;
  /**
   * Research rows: the server-computed content reference of exactly the report version this row was built from. The
   * reviewer submits it with a decision; the review route re-computes it and refuses the decision if the report changed.
   * Null when the content could not be fingerprinted (a decision is then refused, never recorded unbound).
   */
  reviewContent?: LegacyReviewedContent | null;
  /** Research rows: how the recorded human decision relates to this row's content (no attribution on content_changed). */
  reviewBinding?: LegacyReviewBinding;
  /** Research rows: which report version the policy reasons were evaluated against. */
  governanceReasonsBinding?: LegacyPolicyReasonsBinding;
  /**
   * Research rows: whether the status covers the row's current report version (the single classification,
   * lib/governance/legacyReviewBinding.ts). Absent — the full read failed, or a row this binding did not reach — is
   * treated as unverified by the client, never as an approval.
   */
  governanceVersionState?: GovernanceVersionState;
};

function logFirestoreError(context: string, err: unknown): void {
  const e = err as { message?: string; code?: number | string; details?: string };
  console.error(`[governance/queue] Firestore query failed (${context}):`, e?.message ?? err);
  console.error("[governance/queue] Error code:", e?.code ?? "none");
  console.error("[governance/queue] Error details:", e?.details ?? "none");
}

function isFirestoreIndexError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const o = err as { code?: number | string; message?: string };
    if (o.code === 9 || o.code === "FAILED_PRECONDITION") return true;
    const c = typeof o.code === "string" ? o.code.toLowerCase() : "";
    if (c.includes("failed_precondition") || c.includes("failed-precondition")) return true;
    const m = typeof o.message === "string" ? o.message.toLowerCase() : "";
    if (m.includes("index") || m.includes("requires an index")) return true;
  }
  return false;
}

function indexRequiredResponse(): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      error: {
        code: "index_required",
        message: "Firestore composite index required. Check server logs for the creation link.",
      },
    },
    { status: 500 }
  );
}

type OwnerProfileCacheEntry = {
  email: string;
  governanceReviewerUid?: string;
  governanceReviewerAssignedAt?: string;
};

async function getOwnerProfile(uid: string, cache: Map<string, OwnerProfileCacheEntry>): Promise<OwnerProfileCacheEntry> {
  if (cache.has(uid)) return cache.get(uid)!;
  if (!adminDb) {
    const fallback = { email: uid };
    cache.set(uid, fallback);
    return fallback;
  }
  try {
    const snap = await adminDb.collection("users").doc(uid).get();
    const d = snap.data() as Record<string, unknown> | undefined;
    const email = typeof d?.email === "string" ? d.email.trim() : "";
    const governanceReviewerUid =
      typeof d?.governanceReviewerUid === "string" ? d.governanceReviewerUid.trim() : undefined;
    const governanceReviewerAssignedAt =
      typeof d?.governanceReviewerAssignedAt === "string" ? d.governanceReviewerAssignedAt.trim() : undefined;
    const entry: OwnerProfileCacheEntry = {
      email: email || uid,
      governanceReviewerUid,
      governanceReviewerAssignedAt,
    };
    cache.set(uid, entry);
    return entry;
  } catch {
    const entry = { email: uid };
    cache.set(uid, entry);
    return entry;
  }
}

/** Resolve display email (doc → profile → uid) and assigner metadata for the current viewer. */
function resolveQueueOwnerContextSync(
  rowUid: string,
  docUserEmail: string | undefined,
  viewerUid: string,
  cache: Map<string, OwnerProfileCacheEntry>
): { email: string; ownerAssignedReviewerAt?: string } {
  const profile = cache.get(rowUid);
  const fromDoc = typeof docUserEmail === "string" ? docUserEmail.trim() : "";
  if (!profile) {
    return { email: fromDoc || rowUid };
  }
  const email = fromDoc || profile.email || rowUid;
  let ownerAssignedReviewerAt: string | undefined;
  if (profile.governanceReviewerUid === viewerUid && profile.governanceReviewerAssignedAt) {
    ownerAssignedReviewerAt = profile.governanceReviewerAssignedAt;
  }
  return { email, ownerAssignedReviewerAt };
}

async function prefetchOwnerProfilesForQueue(
  uids: Iterable<string>,
  cache: Map<string, OwnerProfileCacheEntry>
): Promise<void> {
  const unique = [...new Set([...uids].filter(Boolean))];
  await Promise.all(unique.map((uid) => getOwnerProfile(uid, cache)));
}

function normalizeGovernanceStatus(raw: string): GovernanceStatus {
  if (raw === "approved" || raw === "needs_review" || raw === "blocked") return raw;
  return "needs_review";
}

function ownerUidFromVerificationDoc(data: Record<string, unknown>): string {
  return String(data.userId ?? data.uid ?? "").trim();
}

function humanizePerModelVerdict(v: string): string {
  const k = v.toLowerCase().replace(/\s+/g, "_");
  const map: Record<string, string> = {
    accurate: "Accurate",
    partially_accurate: "Partially accurate",
    inaccurate: "Inaccurate",
    unverifiable: "Unverifiable",
  };
  return map[k] || v.replace(/_/g, " ");
}

function buildAgreementDissentFromVerification(data: Record<string, unknown>): {
  agreementSummary?: string;
  dissentSummary?: string;
} {
  const mr = data.modelResults;
  if (!Array.isArray(mr)) return {};
  type Row = { verdict: string };
  const usable: Row[] = [];
  for (const row of mr) {
    if (!row || typeof row !== "object") continue;
    const m = row as Record<string, unknown>;
    if (String(m.status ?? "") !== "ok") continue;
    usable.push({ verdict: String(m.verdict ?? "").toLowerCase().replace(/\s+/g, "_") });
  }
  if (usable.length === 0) return {};
  const counts = new Map<string, number>();
  for (const u of usable) {
    counts.set(u.verdict, (counts.get(u.verdict) ?? 0) + 1);
  }
  let majority = "";
  let max = 0;
  for (const [v, c] of counts) {
    if (c > max) {
      max = c;
      majority = v;
    }
  }
  const n = usable.length;
  const agreementSummary = `${max}/${n} models say ${humanizePerModelVerdict(majority).toLowerCase()}`;
  const outliers = mr.filter((row) => {
    if (!row || typeof row !== "object") return false;
    const m = row as Record<string, unknown>;
    if (String(m.status ?? "") !== "ok") return false;
    return String(m.verdict ?? "").toLowerCase().replace(/\s+/g, "_") !== majority;
  }) as Record<string, unknown>[];
  if (outliers.length === 0) return { agreementSummary };
  const parts = outliers.map((o) => {
    const id = String(o.modelId ?? "");
    const v = humanizePerModelVerdict(String(o.verdict ?? ""));
    return `${runModelFamilyName(id)}: ${v}`;
  });
  return { agreementSummary, dissentSummary: `Dissent: ${parts.join("; ")}` };
}

function verificationDisagreementBullets(data: Record<string, unknown>): string[] {
  const mr = data.modelResults;
  if (!Array.isArray(mr)) return [];
  const lines = mr
    .filter((m) => m && typeof m === "object")
    .map((m) => {
      const o = m as Record<string, unknown>;
      return {
        modelId: String(o.modelId ?? ""),
        correctParts: Array.isArray(o.correctParts) ? (o.correctParts as string[]) : [],
        incorrectParts: Array.isArray(o.incorrectParts) ? (o.incorrectParts as string[]) : [],
        // The row's side of the claim (doc 14 D-5): same-side models are never a conflict; non-"ok" rows have none.
        verdict: String(o.status ?? "") === "ok" && typeof o.verdict === "string" ? o.verdict : undefined,
      };
    })
    .filter((x) => x.modelId);
  if (lines.length === 0) return [];
  const { whereModelsDisagree } = buildAgreementDisagreementDigest(lines);
  return whereModelsDisagree.map((d) => d.point).slice(0, 3);
}

function firstVerificationModelSummary(data: Record<string, unknown>): string | undefined {
  const mr = data.modelResults;
  if (!Array.isArray(mr)) return undefined;
  for (const row of mr) {
    if (!row || typeof row !== "object") continue;
    const m = row as Record<string, unknown>;
    if (String(m.status ?? "") !== "ok") continue;
    const s = typeof m.summary === "string" ? m.summary.trim() : "";
    if (s) return truncate(s, 240);
  }
  return undefined;
}

function queueNonOkModelStatusLabel(status: string): string {
  const s = status.toLowerCase();
  if (s === "refused") return "Declined";
  if (s === "error") return "Error";
  if (s === "parse_error") return "Parse error";
  if (s === "failed") return "Failed";
  return "Parse error";
}

/** Rich claim-verification payload for the review queue expanded UI. */
function buildVerificationQueueReviewExtras(data: Record<string, unknown>): {
  modelVerdicts: QueueModelVerdictRow[];
  agreementPoints: string[];
  disagreementPoints: string[];
  correctParts: string[];
  incorrectParts: string[];
} {
  const mr = data.modelResults;
  if (!Array.isArray(mr)) {
    return { modelVerdicts: [], agreementPoints: [], disagreementPoints: [], correctParts: [], incorrectParts: [] };
  }

  const modelVerdicts: QueueModelVerdictRow[] = [];
  for (const row of mr) {
    if (!row || typeof row !== "object") continue;
    const m = row as Record<string, unknown>;
    const modelId = String(m.modelId ?? "");
    if (!modelId) continue;
    const status = String(m.status ?? "");
    if (status !== "ok") {
      modelVerdicts.push({ modelId, verdict: queueNonOkModelStatusLabel(status), confidence: "" });
      continue;
    }
    const verdictRaw = String(m.verdict ?? m.verdictLabel ?? "");
    const confRaw = String(m.confidence ?? "").trim().toLowerCase();
    const confidence =
      confRaw === "high" || confRaw === "medium" || confRaw === "low"
        ? `${confRaw} confidence`
        : String(m.confidence ?? "").trim();
    const summaryRaw = typeof m.summary === "string" ? m.summary.trim().substring(0, 200) : "";
    modelVerdicts.push({
      modelId,
      verdict: humanizePerModelVerdict(verdictRaw),
      confidence,
      ...(summaryRaw ? { summary: summaryRaw } : {}),
    });
  }

  const usable = mr.filter((row) => {
    if (!row || typeof row !== "object") return false;
    return String((row as Record<string, unknown>).status ?? "") === "ok";
  }) as Record<string, unknown>[];
  const total = Math.max(1, usable.length);

  const verdictCounts: Record<string, string[]> = {};
  for (const row of usable) {
    const m = row as Record<string, unknown>;
    const v = String(m.verdict ?? m.verdictLabel ?? "unknown").toLowerCase().replace(/\s+/g, "_");
    const id = String(m.modelId ?? "");
    if (!verdictCounts[v]) verdictCounts[v] = [];
    verdictCounts[v].push(id);
  }

  const agreementPoints: string[] = [];
  const disagreementPoints: string[] = [];
  for (const [verdict, models] of Object.entries(verdictCounts)) {
    const humanV = humanizePerModelVerdict(verdict);
    if (models.length >= 3) {
      agreementPoints.push(`${models.length}/${total} models rate this as ${humanV.toLowerCase()}`);
    }
    if (models.length === 1 || models.length === 2) {
      const names = models.map((id) => runModelFamilyName(id)).join(", ");
      disagreementPoints.push(`${names} rated as ${humanV.toLowerCase()} (others disagree)`);
    }
  }

  const correctParts: string[] = [];
  const incorrectParts: string[] = [];
  for (const row of usable) {
    const m = row as Record<string, unknown>;
    const cp = m.correctParts;
    const ip = m.incorrectParts;
    if (Array.isArray(cp)) {
      for (const part of cp.slice(0, 2)) {
        if (typeof part === "string" && part.trim() && !correctParts.includes(part.trim())) {
          correctParts.push(part.trim());
        }
      }
    }
    if (Array.isArray(ip)) {
      for (const part of ip.slice(0, 2)) {
        if (typeof part === "string" && part.trim() && !incorrectParts.includes(part.trim())) {
          incorrectParts.push(part.trim());
        }
      }
    }
  }

  return {
    modelVerdicts,
    agreementPoints,
    disagreementPoints,
    correctParts: correctParts.slice(0, 5),
    incorrectParts: incorrectParts.slice(0, 5),
  };
}

function pushDisagreementLine(out: string[], line: string) {
  const t = line.trim();
  if (t && !out.includes(t)) out.push(t);
}

function extractResearchDisagreementBullets(data: Record<string, unknown>): string[] {
  const out: string[] = [];
  const candidates = [
    data.synthesizedStructuredReport,
    data.synthesizedReportV2,
    data.structuredSynthesis,
    (data.synthesis as Record<string, unknown> | undefined)?.structured,
  ];
  for (const rep of candidates) {
    if (!rep || typeof rep !== "object") continue;
    const r = rep as Record<string, unknown>;
    const d1 = r.disagreements;
    if (Array.isArray(d1)) {
      for (const item of d1) {
        if (typeof item === "string") pushDisagreementLine(out, item);
        else if (item && typeof item === "object") {
          const o = item as Record<string, unknown>;
          const topic = String(o.topic ?? "");
          const why = String(o.whyTheyDiffer ?? o.description ?? o.summary ?? "");
          const point = topic && why ? `${topic}: ${why}` : topic || why;
          pushDisagreementLine(out, truncate(point, 280));
        }
        if (out.length >= 3) return out.slice(0, 3);
      }
    }
    const kd = r.keyDisagreements;
    if (Array.isArray(kd)) {
      for (const item of kd) {
        if (typeof item === "string") pushDisagreementLine(out, item);
        else if (item && typeof item === "object") {
          const o = item as Record<string, unknown>;
          const topic = String(o.topic ?? "");
          const summary = String(o.summary ?? "");
          const point = topic && summary ? `${topic}: ${summary}` : topic || summary;
          pushDisagreementLine(out, truncate(point, 280));
        }
        if (out.length >= 3) return out.slice(0, 3);
      }
    }
    if (out.length >= 3) break;
  }
  return out.slice(0, 3);
}

function extractResearchSynthesisQueueExtras(data: Record<string, unknown>): {
  keyFindings: string[];
  disagreementPoints: string[];
} {
  const keyFindings: string[] = [];
  const disagreementPoints: string[] = [];
  const seenK = new Set<string>();
  const seenD = new Set<string>();
  const pushFinding = (raw: string) => {
    const t = raw.trim();
    if (!t || seenK.has(t) || keyFindings.length >= 3) return;
    seenK.add(t);
    keyFindings.push(truncate(t, 280));
  };
  const pushDisagreementPoint = (raw: string) => {
    const t = raw.trim();
    if (!t || seenD.has(t) || disagreementPoints.length >= 3) return;
    seenD.add(t);
    disagreementPoints.push(truncate(t, 280));
  };

  const synthRoot = data.structuredSynthesis ?? data.synthesis;
  const candidates: unknown[] = [];
  if (synthRoot && typeof synthRoot === "object") {
    candidates.push(synthRoot);
    const nested = (synthRoot as Record<string, unknown>).structured;
    if (nested && typeof nested === "object") candidates.push(nested);
  }

  for (const rep of candidates) {
    if (!rep || typeof rep !== "object") continue;
    const r = rep as Record<string, unknown>;
    const kf = r.keyFindings;
    if (Array.isArray(kf)) {
      for (const f of kf) {
        if (keyFindings.length >= 3) break;
        if (typeof f === "string") pushFinding(f);
        else if (f && typeof f === "object") {
          const o = f as Record<string, unknown>;
          pushFinding(String(o.finding ?? o.claim ?? o.description ?? ""));
        }
      }
    }
    const dg = r.disagreements;
    if (Array.isArray(dg)) {
      for (const d of dg) {
        if (disagreementPoints.length >= 3) break;
        if (typeof d === "string") pushDisagreementPoint(d);
        else if (d && typeof d === "object") {
          const o = d as Record<string, unknown>;
          pushDisagreementPoint(String(o.point ?? o.description ?? o.topic ?? o.whyTheyDiffer ?? ""));
        }
      }
    }
    if (keyFindings.length >= 3 && disagreementPoints.length >= 3) break;
  }

  return { keyFindings, disagreementPoints };
}

/**
 * Executing-model independence of a queue row, as ADDITIVE presentation keys only. The governance-queue DTO's base
 * fields (consensus score, evidence quality, agreement / dissent / disagreement lines) are the stored values computed
 * exactly as before the independent-voice rule; these keys only tell a renderer what may be presented as agreement or
 * disagreement between independent executing models. Key order: consensusWithheld, modelIndependence,
 * qualifiedDisagreements, singleModelAssessment.
 */
type QueueIndependenceKeys = Pick<
  RunSummary,
  "consensusWithheld" | "modelIndependence" | "qualifiedDisagreements" | "singleModelAssessment"
>;

/** The claim digest's conflicting-assessment points, each with the two slots it names (classified by the caller). */
function verificationDisagreementDigest(data: Record<string, unknown>): Array<{ point: string; models: string[] }> {
  const mr = data.modelResults;
  if (!Array.isArray(mr)) return [];
  const lines = mr
    .filter((m) => m && typeof m === "object")
    .map((m) => {
      const o = m as Record<string, unknown>;
      return {
        modelId: String(o.modelId ?? ""),
        correctParts: Array.isArray(o.correctParts) ? (o.correctParts as string[]) : [],
        incorrectParts: Array.isArray(o.incorrectParts) ? (o.incorrectParts as string[]) : [],
        // The row's side of the claim (doc 14 D-5): same-side models are never a conflict; non-"ok" rows have none.
        verdict: String(o.status ?? "") === "ok" && typeof o.verdict === "string" ? o.verdict : undefined,
      };
    })
    .filter((x) => x.modelId);
  if (lines.length === 0) return [];
  return buildAgreementDisagreementDigest(lines).whereModelsDisagree;
}

/** One stored research disagreement: its display line and the raw stored item (kept for model attribution). */
type StoredDisagreementLine = { text: string; item: unknown };

/**
 * C-c (CC-16, D-2): the qualified research list is NOT capped. A capped list hid genuine lines on the dashboard (a
 * saturated list cannot establish any line as genuine, so every stored line was withheld). It is bounded by the stored
 * report's own disagreement lists; exact duplicates are listed once. Base (35933c8) keys are unchanged.
 */

function pushStoredDisagreementLine(out: StoredDisagreementLine[], line: string, item: unknown) {
  const t = line.trim();
  if (t && !out.some((o) => o.text === t)) out.push({ text: t, item });
}

/** Every stored research disagreement line with its stored item (uncapped; the same lines as `extractResearchDisagreementBullets`). */
function storedResearchDisagreementLines(data: Record<string, unknown>): StoredDisagreementLine[] {
  const out: StoredDisagreementLine[] = [];
  const candidates = [
    data.synthesizedStructuredReport,
    data.synthesizedReportV2,
    data.structuredSynthesis,
    (data.synthesis as Record<string, unknown> | undefined)?.structured,
  ];
  for (const rep of candidates) {
    if (!rep || typeof rep !== "object") continue;
    const r = rep as Record<string, unknown>;
    const d1 = r.disagreements;
    if (Array.isArray(d1)) {
      for (const item of d1) {
        if (typeof item === "string") pushStoredDisagreementLine(out, item, item);
        else if (item && typeof item === "object") {
          const o = item as Record<string, unknown>;
          const topic = String(o.topic ?? "");
          const why = String(o.whyTheyDiffer ?? o.description ?? o.summary ?? "");
          const point = topic && why ? `${topic}: ${why}` : topic || why;
          pushStoredDisagreementLine(out, truncate(point, 280), item);
        }
      }
    }
    const kd = r.keyDisagreements;
    if (Array.isArray(kd)) {
      for (const item of kd) {
        if (typeof item === "string") pushStoredDisagreementLine(out, item, item);
        else if (item && typeof item === "object") {
          const o = item as Record<string, unknown>;
          const topic = String(o.topic ?? "");
          const summary = String(o.summary ?? "");
          const point = topic && summary ? `${topic}: ${summary}` : topic || summary;
          pushStoredDisagreementLine(out, truncate(point, 280), item);
        }
      }
    }
  }
  return out;
}

/** Every stored synthesis disagreement point with its stored item (uncapped; the same points as `extractResearchSynthesisQueueExtras`). */
function storedResearchSynthesisDisagreementPoints(data: Record<string, unknown>): StoredDisagreementLine[] {
  const disagreementPoints: StoredDisagreementLine[] = [];
  const seenD = new Set<string>();
  const pushDisagreementPoint = (raw: string, item: unknown) => {
    const t = raw.trim();
    if (!t || seenD.has(t)) return;
    seenD.add(t);
    disagreementPoints.push({ text: truncate(t, 280), item });
  };

  const synthRoot = data.structuredSynthesis ?? data.synthesis;
  const candidates: unknown[] = [];
  if (synthRoot && typeof synthRoot === "object") {
    candidates.push(synthRoot);
    const nested = (synthRoot as Record<string, unknown>).structured;
    if (nested && typeof nested === "object") candidates.push(nested);
  }

  for (const rep of candidates) {
    if (!rep || typeof rep !== "object") continue;
    const dg = (rep as Record<string, unknown>).disagreements;
    if (Array.isArray(dg)) {
      for (const d of dg) {
        if (typeof d === "string") pushDisagreementPoint(d, d);
        else if (d && typeof d === "object") {
          const o = d as Record<string, unknown>;
          pushDisagreementPoint(String(o.point ?? o.description ?? o.topic ?? o.whyTheyDiffer ?? ""), d);
        }
      }
    }
  }
  return disagreementPoints;
}

/**
 * The stored research lines that are NOT disagreements between independent executing models
 * (lib/panel/storedDisagreementIndependence.ts), each with its reason (every one; C-c CC-16).
 */
function qualifiedResearchDisagreements(
  lines: readonly StoredDisagreementLine[],
  ctx: StoredRunIndependenceContext
): QueueQualifiedDisagreement[] {
  const qualified: QueueQualifiedDisagreement[] = [];
  for (const line of lines) {
    const basis = classifyStoredDisagreement(line.item, ctx);
    if (basis !== "cross_model") qualified.push({ text: line.text, basis });
  }
  return qualified;
}

/** Research row: additive independence keys (presentation only). */
function researchQueueIndependenceKeys(
  data: Record<string, unknown>,
  gi: { consensusScore: number | null; evidenceQuality: string | null }
): QueueIndependenceKeys {
  const independenceCtx = storedRunIndependenceContext(data);
  const qualifiedDisagreements: QueueQualifiedDisagreement[] = [];
  for (const q of [
    ...qualifiedResearchDisagreements(storedResearchDisagreementLines(data), independenceCtx),
    ...qualifiedResearchDisagreements(storedResearchSynthesisDisagreementPoints(data), independenceCtx),
  ]) {
    if (!qualifiedDisagreements.some((x) => x.text === q.text)) qualifiedDisagreements.push(q);
  }
  // A stored research score is presented only when the persisted rows prove ≥ 2 independent executing models
  // (lib/panel/independentVoices.ts); the stored value itself stays in the DTO.
  const consensusWithheld =
    gi.consensusScore == null && gi.evidenceQuality == null
      ? undefined
      : consensusScoreWithheldReason(independenceCtx.independence);
  return {
    ...(consensusWithheld ? { consensusWithheld } : {}),
    ...(independenceCtx.independence !== "independent" ? { modelIndependence: independenceCtx.independence } : {}),
    ...(qualifiedDisagreements.length > 0 ? { qualifiedDisagreements } : {}),
  };
}

/** Claim-verification row: additive independence keys (presentation only; lib/governance/queueVerificationAgreement.ts). */
function verificationQueueIndependenceKeys(
  data: Record<string, unknown>,
  gi: { consensusScore: number | null; evidenceQuality: string | null }
): QueueIndependenceKeys {
  const agreement = buildQueueVerificationAgreement(data, {
    kind: "verification",
    humanize: humanizePerModelVerdict,
    digest: verificationDisagreementDigest(data),
  });
  // Independence of the stored per-model rows (lib/panel/storedVerificationIndependence.ts).
  const independence = storedVerificationConsensusIndependence(data);
  const consensusWithheld =
    gi.consensusScore == null && gi.evidenceQuality == null ? undefined : consensusScoreWithheldReason(independence);
  return {
    ...(consensusWithheld ? { consensusWithheld } : {}),
    ...(independence !== "independent" ? { modelIndependence: independence } : {}),
    ...(agreement.qualifiedDisagreements.length > 0 ? { qualifiedDisagreements: agreement.qualifiedDisagreements } : {}),
    ...(agreement.singleModelAssessment ? { singleModelAssessment: agreement.singleModelAssessment } : {}),
  };
}

/** Video row: additive independence keys (presentation only). Video slots are never substituted. */
function videoQueueIndependenceKeys(data: Record<string, unknown>): QueueIndependenceKeys {
  const agreement = buildQueueVerificationAgreement(data, {
    kind: "video",
    humanize: humanizeVideoVerdict,
    digest: verificationDisagreementDigest(data),
  });
  const storedScore = typeof data.consensusScore === "number" ? data.consensusScore : null;
  const storedEvidence = typeof data.evidenceQuality === "string" ? data.evidenceQuality : null;
  const consensusWithheld =
    storedScore == null && storedEvidence == null ? undefined : consensusScoreWithheldReason(agreement.modelIndependence);
  return {
    ...(consensusWithheld ? { consensusWithheld } : {}),
    ...(agreement.modelIndependence !== "independent" ? { modelIndependence: agreement.modelIndependence } : {}),
    ...(agreement.qualifiedDisagreements.length > 0 ? { qualifiedDisagreements: agreement.qualifiedDisagreements } : {}),
    ...(agreement.singleModelAssessment ? { singleModelAssessment: agreement.singleModelAssessment } : {}),
  };
}

/**
 * Builds every research row of the returned page, and its content reference, from ONE full read of the run, so the
 * evidence a reviewer is shown and the reference they submit describe the same report version. (The listing reads
 * above use a field projection, which cannot be fingerprinted.) A run deleted, re-owned or failing Workspace integrity
 * since the listing is dropped from the page. If the read fails, rows are returned without a reference and a decision on
 * them is refused until the queue is reloaded.
 */
async function bindResearchRowsToCurrentContent(rows: RunSummary[]): Promise<RunSummary[]> {
  const db = adminDb;
  const research = rows.filter((r) => r.collection === "runs");
  if (!db || research.length === 0) return rows;
  let snaps: FirebaseFirestore.DocumentSnapshot[];
  try {
    snaps = await db.getAll(...research.map((r) => db.collection("runs").doc(r.runId)));
  } catch (err) {
    logFirestoreError("queue review-content read", err);
    return rows.map((r) => (r.collection === "runs" ? { ...r, reviewContent: null } : r));
  }
  const byId = new Map(snaps.map((snap) => [snap.id, snap]));
  const validateWorkspace = createRunWorkspaceIntegrityBatch();
  const out: RunSummary[] = [];
  for (const r of rows) {
    if (r.collection !== "runs") {
      out.push(r);
      continue;
    }
    const snap = byId.get(r.runId);
    if (!snap || !snap.exists) continue;
    const full = (snap.data() ?? {}) as Record<string, unknown>;
    if (String(full.userId ?? "") !== r.userId) continue;
    if ((await validateWorkspace(full)).classification === "invalid") continue;
    const rebuilt = summarizeResearch(r.runId, full, r.userEmail);
    if (r.ownerAssignedReviewerAt) rebuilt.ownerAssignedReviewerAt = r.ownerAssignedReviewerAt;
    // Only a report that can take a decision carries a reference; null tells the UI no decision is possible here.
    rebuilt.reviewContent = legacyDecisionEligibility(full).ok ? legacyReviewedContent(full) : null;
    rebuilt.reviewBinding = legacyReviewBinding(full);
    rebuilt.governanceReasonsBinding = legacyPolicyReasonsBinding(full);
    const versionState = legacyDecisionVersionState(full);
    if (versionState) rebuilt.governanceVersionState = versionState;
    if (rebuilt.reviewBinding === "content_changed") {
      // An earlier decision never describes changed content.
      delete rebuilt.governanceReviewedBy;
      delete rebuilt.governanceReviewedAt;
      delete rebuilt.governanceReviewComment;
    }
    out.push(rebuilt);
  }
  return out;
}

function summarizeResearch(id: string, data: Record<string, unknown>, email: string): RunSummary {
  const reasons = Array.isArray(data.governanceReasons) ? (data.governanceReasons as string[]) : [];
  if (reasons.includes("Consensus score not available")) {
    const score = researchConsensusScoreFromRunDoc(data);
    if (score != null) {
      console.log(
        `[governance/queue] A run carries a consensus score but was evaluated without it — needs re-evaluation`
      );
    }
  }

  const gi = governanceInputFromResearchRun(data);
  const disagreements = extractResearchDisagreementBullets(data);
  const { keyFindings, disagreementPoints } = extractResearchSynthesisQueueExtras(data);
  return {
    runId: id,
    collection: "runs",
    runType: "research",
    question: truncate(String(data.question ?? data.query ?? ""), 200),
    consensusScore: gi.consensusScore,
    evidenceQuality: gi.evidenceQuality,
    governanceStatus: normalizeGovernanceStatus(String(data.governanceStatus ?? "needs_review")),
    governanceReasons: Array.isArray(data.governanceReasons) ? (data.governanceReasons as string[]) : [],
    modelHealth: gi.modelHealth,
    ...(disagreements.length > 0 ? { disagreements } : {}),
    ...(keyFindings.length > 0 ? { keyFindings } : {}),
    ...(disagreementPoints.length > 0 ? { disagreementPoints } : {}),
    createdAt: new Date(firestoreMillis(data.createdAt) || Date.now()).toISOString(),
    userId: String(data.userId ?? ""),
    userEmail: email,
    governanceReviewedBy: typeof data.governanceReviewedBy === "string" ? data.governanceReviewedBy : undefined,
    governanceReviewedAt: typeof data.governanceReviewedAt === "string" ? data.governanceReviewedAt : undefined,
    governanceReviewComment:
      typeof data.governanceReviewComment === "string" ? data.governanceReviewComment : undefined,
    ...researchQueueIndependenceKeys(data, gi),
  };
}

function summarizeVerification(id: string, data: Record<string, unknown>, email: string): RunSummary {
  const gi = governanceInputFromVerificationDoc(data);
  const createdMs =
    firestoreMillis(data.timestamp) ||
    firestoreMillis(data.createdAt) ||
    firestoreMillis(data.verifiedAt) ||
    Date.now();
  const ownerUid = ownerUidFromVerificationDoc(data);
  const established = buildVerificationQueueReviewExtras(data);
  const establishedSummary = buildAgreementDissentFromVerification(data);
  const establishedDigest = verificationDisagreementBullets(data);
  const claimVerdictSummary = firstVerificationModelSummary(data);
  // Owner ruling 2026-11-18 (R4, MAJOR-1): the claim lines go through the shared statement basis
  // (lib/verification/claimQueuePresentation.ts). The established lines are kept only when every answering slot is its
  // own identified executing model; per-row labels and the score basis are additive. Governance evaluation untouched.
  const claim = claimQueuePresentation(data, humanizePerModelVerdict, verificationDisagreementDigest(data));
  const reviewExtras = {
    ...established,
    modelVerdicts: established.modelVerdicts.map((m) => {
      const label = claim.rowLabels.get(m.modelId);
      return label ? { modelId: m.modelId, label, verdict: m.verdict, confidence: m.confidence, ...(m.summary ? { summary: m.summary } : {}) } : m;
    }),
    ...(claim.lines ? { agreementPoints: claim.lines.agreementPoints, disagreementPoints: claim.lines.disagreementPoints } : {}),
  };
  const { agreementSummary, dissentSummary } = claim.lines
    ? { agreementSummary: claim.lines.agreementSummary, dissentSummary: claim.lines.dissentSummary }
    : establishedSummary;
  const digestDisagreements = claim.lines ? claim.lines.disagreements : establishedDigest;
  const independenceKeys = verificationQueueIndependenceKeys(data, gi);
  const extraQualified = claim.lines?.qualified ?? [];
  const qualifiedDisagreements = [...(independenceKeys.qualifiedDisagreements ?? [])];
  for (const q of extraQualified) if (!qualifiedDisagreements.some((x) => x.text === q.text)) qualifiedDisagreements.push(q);
  return {
    runId: id,
    collection: "verifications",
    runType: "verification",
    question: truncate(String(data.claim ?? data.question ?? ""), 200),
    consensusScore: gi.consensusScore,
    evidenceQuality: gi.evidenceQuality,
    governanceStatus: normalizeGovernanceStatus(String(data.governanceStatus ?? "needs_review")),
    governanceReasons: Array.isArray(data.governanceReasons) ? (data.governanceReasons as string[]) : [],
    modelHealth: gi.modelHealth,
    verificationVerdict: data.verdict != null ? String(data.verdict) : undefined,
    ...(reviewExtras.modelVerdicts.length > 0 ? { modelVerdicts: reviewExtras.modelVerdicts } : {}),
    ...(reviewExtras.agreementPoints.length > 0 ? { agreementPoints: reviewExtras.agreementPoints } : {}),
    ...(reviewExtras.disagreementPoints.length > 0 ? { disagreementPoints: reviewExtras.disagreementPoints } : {}),
    ...(reviewExtras.correctParts.length > 0 ? { correctParts: reviewExtras.correctParts } : {}),
    ...(reviewExtras.incorrectParts.length > 0 ? { incorrectParts: reviewExtras.incorrectParts } : {}),
    ...(agreementSummary ? { agreementSummary } : {}),
    ...(dissentSummary ? { dissentSummary } : {}),
    ...(digestDisagreements.length > 0 ? { disagreements: digestDisagreements } : {}),
    ...(claimVerdictSummary ? { claimVerdictSummary } : {}),
    createdAt: new Date(createdMs).toISOString(),
    userId: ownerUid || String(data.userId ?? ""),
    userEmail: email,
    governanceReviewedBy: typeof data.governanceReviewedBy === "string" ? data.governanceReviewedBy : undefined,
    governanceReviewedAt: typeof data.governanceReviewedAt === "string" ? data.governanceReviewedAt : undefined,
    governanceReviewComment:
      typeof data.governanceReviewComment === "string" ? data.governanceReviewComment : undefined,
    ...independenceKeys,
    ...(qualifiedDisagreements.length > 0 ? { qualifiedDisagreements } : {}),
    ...(claim.singleModelAssessment && independenceKeys.singleModelAssessment ? { singleModelAssessment: claim.singleModelAssessment } : {}),
    ...(claim.consensusBasis && !independenceKeys.consensusWithheld ? { consensusBasis: claim.consensusBasis } : {}),
  };
}

function hasEvaluatedGovernance(data: Record<string, unknown>): boolean {
  const s = data.governanceStatus;
  return s === "approved" || s === "needs_review" || s === "blocked";
}

function isClaimVerificationRow(data: Record<string, unknown>): boolean {
  const t = data.type;
  return t === "claim_verification" || t === undefined || t === null;
}

function isVideoVerificationRow(data: Record<string, unknown>): boolean {
  return data.type === "video_verification";
}

function humanizeVideoVerdict(v: string): string {
  const k = v.toLowerCase().replace(/\s+/g, "_");
  const map: Record<string, string> = {
    authentic: "Authentic",
    likely_manipulated: "Likely manipulated",
    inconclusive: "Inconclusive",
    insufficient: "Insufficient",
  };
  return map[k] || v.replace(/_/g, " ");
}

function videoModelHealth(data: Record<string, unknown>): { ok: number; substituted: number; failed: number } {
  const mr = data.modelResults;
  if (!Array.isArray(mr)) return { ok: 0, substituted: 0, failed: 0 };
  let ok = 0;
  let failed = 0;
  for (const row of mr) {
    if (!row || typeof row !== "object") continue;
    const s = String((row as Record<string, unknown>).status ?? "");
    if (s === "ok") ok += 1;
    else failed += 1;
  }
  return { ok, substituted: 0, failed };
}

function buildAgreementDissentFromVideo(data: Record<string, unknown>): {
  agreementSummary?: string;
  dissentSummary?: string;
} {
  const mr = data.modelResults;
  if (!Array.isArray(mr)) return {};
  type Row = { verdict: string };
  const usable: Row[] = [];
  for (const row of mr) {
    if (!row || typeof row !== "object") continue;
    const m = row as Record<string, unknown>;
    if (String(m.status ?? "") !== "ok") continue;
    usable.push({ verdict: String(m.verdict ?? "").toLowerCase().replace(/\s+/g, "_") });
  }
  if (usable.length === 0) return {};
  const counts = new Map<string, number>();
  for (const u of usable) {
    counts.set(u.verdict, (counts.get(u.verdict) ?? 0) + 1);
  }
  let majority = "";
  let max = 0;
  for (const [v, c] of counts) {
    if (c > max) {
      max = c;
      majority = v;
    }
  }
  const n = usable.length;
  const agreementSummary = `${max}/${n} models say ${humanizeVideoVerdict(majority).toLowerCase()}`;
  const outliers = mr.filter((row) => {
    if (!row || typeof row !== "object") return false;
    const m = row as Record<string, unknown>;
    if (String(m.status ?? "") !== "ok") return false;
    return String(m.verdict ?? "").toLowerCase().replace(/\s+/g, "_") !== majority;
  }) as Record<string, unknown>[];
  if (outliers.length === 0) return { agreementSummary };
  const parts = outliers.map((o) => {
    const id = String(o.modelId ?? "");
    const v = humanizeVideoVerdict(String(o.verdict ?? ""));
    return `${runModelFamilyName(id)}: ${v}`;
  });
  return { agreementSummary, dissentSummary: `Dissent: ${parts.join("; ")}` };
}

/** Per-model video authenticity rows for the expanded queue UI. */
function buildVideoQueueReviewExtras(data: Record<string, unknown>): {
  modelVerdicts: QueueModelVerdictRow[];
  agreementPoints: string[];
  disagreementPoints: string[];
} {
  const mr = data.modelResults;
  if (!Array.isArray(mr)) {
    return { modelVerdicts: [], agreementPoints: [], disagreementPoints: [] };
  }

  const modelVerdicts: QueueModelVerdictRow[] = [];
  for (const row of mr) {
    if (!row || typeof row !== "object") continue;
    const m = row as Record<string, unknown>;
    const modelId = String(m.modelId ?? "");
    if (!modelId) continue;
    const status = String(m.status ?? "");
    if (status !== "ok") {
      modelVerdicts.push({ modelId, verdict: queueNonOkModelStatusLabel(status), confidence: "" });
      continue;
    }
    const verdictRaw = String(m.verdict ?? "");
    const confRaw = String(m.confidence ?? "").trim().toLowerCase();
    const confidence =
      confRaw === "high" || confRaw === "medium" || confRaw === "low"
        ? `${confRaw} confidence`
        : String(m.confidence ?? "").trim();
    const summaryRaw = typeof m.summary === "string" ? m.summary.trim().substring(0, 200) : "";
    modelVerdicts.push({
      modelId,
      verdict: humanizeVideoVerdict(verdictRaw),
      confidence,
      ...(summaryRaw ? { summary: summaryRaw } : {}),
    });
  }

  const usable = mr.filter((row) => {
    if (!row || typeof row !== "object") return false;
    return String((row as Record<string, unknown>).status ?? "") === "ok";
  }) as Record<string, unknown>[];
  const total = Math.max(1, usable.length);

  const verdictCounts: Record<string, string[]> = {};
  for (const row of usable) {
    const m = row as Record<string, unknown>;
    const v = String(m.verdict ?? "unknown").toLowerCase().replace(/\s+/g, "_");
    const id = String(m.modelId ?? "");
    if (!verdictCounts[v]) verdictCounts[v] = [];
    verdictCounts[v].push(id);
  }

  const agreementPoints: string[] = [];
  const disagreementPoints: string[] = [];
  for (const [verdict, models] of Object.entries(verdictCounts)) {
    const humanV = humanizeVideoVerdict(verdict);
    if (models.length >= 2) {
      agreementPoints.push(`${models.length}/${total} models rate as ${humanV.toLowerCase()}`);
    }
    if (models.length === 1 && total > 1) {
      const names = models.map((id) => runModelFamilyName(id)).join(", ");
      disagreementPoints.push(`${names} rated as ${humanV.toLowerCase()} (others disagree)`);
    }
  }

  return { modelVerdicts, agreementPoints, disagreementPoints };
}

function firstVideoModelSummary(data: Record<string, unknown>): string | undefined {
  const mr = data.modelResults;
  if (!Array.isArray(mr)) return undefined;
  for (const row of mr) {
    if (!row || typeof row !== "object") continue;
    const m = row as Record<string, unknown>;
    if (String(m.status ?? "") !== "ok") continue;
    const s = typeof m.summary === "string" ? m.summary.trim() : "";
    if (s) return truncate(s, 240);
  }
  return undefined;
}

function summarizeVideo(id: string, data: Record<string, unknown>, email: string): RunSummary {
  const meta = (data.metadata as Record<string, unknown> | undefined) ?? {};
  const duration =
    typeof meta.duration === "number" && Number.isFinite(meta.duration) ? Math.round(meta.duration) : null;
  const w = typeof meta.width === "number" ? meta.width : "?";
  const h = typeof meta.height === "number" ? meta.height : "?";
  const fn =
    typeof data.fileName === "string" && data.fileName.trim() ? data.fileName.trim() : "Uploaded video";
  const question = truncate(`Video: ${fn} (${duration != null ? `${duration}s` : "unknown"}, ${w}x${h})`, 200);
  const createdMs = firestoreMillis(data.timestamp) || Date.now();
  const reviewExtras = buildVideoQueueReviewExtras(data);
  const { agreementSummary, dissentSummary } = buildAgreementDissentFromVideo(data);
  const digestDisagreements = verificationDisagreementBullets(data);
  const videoSummary = firstVideoModelSummary(data);

  return {
    runId: id,
    collection: "videoVerifications",
    runType: "video",
    question,
    consensusScore: typeof data.consensusScore === "number" ? data.consensusScore : null,
    evidenceQuality: typeof data.evidenceQuality === "string" ? data.evidenceQuality : null,
    governanceStatus: normalizeGovernanceStatus(String(data.governanceStatus ?? "needs_review")),
    governanceReasons: Array.isArray(data.governanceReasons) ? (data.governanceReasons as string[]) : [],
    modelHealth: videoModelHealth(data),
    verificationVerdict: data.verdict != null ? String(data.verdict) : undefined,
    ...(reviewExtras.modelVerdicts.length > 0 ? { modelVerdicts: reviewExtras.modelVerdicts } : {}),
    ...(reviewExtras.agreementPoints.length > 0 ? { agreementPoints: reviewExtras.agreementPoints } : {}),
    ...(reviewExtras.disagreementPoints.length > 0 ? { disagreementPoints: reviewExtras.disagreementPoints } : {}),
    ...(agreementSummary ? { agreementSummary } : {}),
    ...(dissentSummary ? { dissentSummary } : {}),
    ...(digestDisagreements.length > 0 ? { disagreements: digestDisagreements } : {}),
    ...(videoSummary ? { claimVerdictSummary: videoSummary } : {}),
    createdAt: new Date(createdMs).toISOString(),
    userId: String(data.userId ?? ""),
    userEmail: email,
    governanceReviewedBy: typeof data.governanceReviewedBy === "string" ? data.governanceReviewedBy : undefined,
    governanceReviewedAt: typeof data.governanceReviewedAt === "string" ? data.governanceReviewedAt : undefined,
    governanceReviewComment:
      typeof data.governanceReviewComment === "string" ? data.governanceReviewComment : undefined,
    ...videoQueueIndependenceKeys(data),
  };
}

/**
 * Research runs: must have governanceStatus (evaluation wired on pipeline).
 * Claim verifications: include rows without governance when filter is needs_review/all
 * (older docs, or evaluateAndStore skipped/failed) so they still appear for review.
 */
function researchCreatedMs(data: Record<string, unknown>): number {
  return firestoreMillis(data.createdAt);
}

function verificationTimeMs(data: Record<string, unknown>): number {
  return (
    firestoreMillis(data.timestamp) ||
    firestoreMillis(data.createdAt) ||
    firestoreMillis(data.verifiedAt)
  );
}

function filterRowForQueue(
  data: Record<string, unknown>,
  statusFilter: string,
  source: "runs" | "verifications" | "videoVerifications"
): boolean {
  const evaluated = hasEvaluatedGovernance(data);
  if (source === "verifications" && isClaimVerificationRow(data) && !evaluated) {
    return statusFilter === "needs_review" || statusFilter === "all";
  }
  if (source === "videoVerifications" && isVideoVerificationRow(data) && !evaluated) {
    return statusFilter === "needs_review" || statusFilter === "all";
  }
  if (!evaluated) return false;
  if (statusFilter === "all") return true;
  return String(data.governanceStatus ?? "") === statusFilter;
}

/** userId + orderBy only — uses existing composite (userId, createdAt desc). */
function runsQuerySimple(visibleUserIds: string[], fetchLimit: number): Query {
  if (!adminDb) throw new Error("no db");
  const capped = Math.min(25, Math.max(1, fetchLimit));
  const col = adminDb.collection("runs");
  const base =
    visibleUserIds.length === 1
      ? col.where("userId", "==", visibleUserIds[0]).orderBy("createdAt", "desc").limit(capped)
      : col.where("userId", "in", visibleUserIds).orderBy("createdAt", "desc").limit(capped);
  return base.select(...RUN_QUEUE_FIELDS);
}

/**
 * One equality query per owner (single-field index). Merge, dedupe, sort in memory.
 * Avoids `in` + orderBy edge cases and works when some docs omit `timestamp` (sort uses fallbacks).
 */
async function fetchVerificationDocsForOwners(
  visibleUserIds: string[],
  fetchLimit: number
): Promise<{ docs: QueryDocumentSnapshot[]; perOwnerLimit: number }> {
  if (!adminDb) throw new Error("no db");
  const col = adminDb.collection("verifications");
  const perOwnerLimit = Math.min(
    25,
    Math.max(12, Math.ceil(fetchLimit / Math.max(1, visibleUserIds.length)) + 4)
  );
  const snaps = await Promise.all(
    visibleUserIds.map((ownerId) =>
      col.where("userId", "==", ownerId).select(...VER_QUEUE_FIELDS).limit(perOwnerLimit).get()
    )
  );
  const byId = new Map<string, QueryDocumentSnapshot>();
  for (const s of snaps) {
    for (const d of s.docs) {
      byId.set(d.id, d);
    }
  }
  return { docs: [...byId.values()], perOwnerLimit };
}

type StagedQueueRow = {
  sortKey: number;
  kind: "research" | "verification" | "video";
  docId: string;
  data: Record<string, unknown>;
  rowUid: string;
  docEmail?: string;
};

async function loadRunsStagedForQueue(
  visibleUserIds: string[],
  visibleSet: Set<string>,
  fetchLimit: number,
  queueCutoffMs: number,
  statusFilter: string
): Promise<{ staged: StagedQueueRow[]; snapSize: number }> {
  const runsSnap = await runsQuerySimple(visibleUserIds, fetchLimit).get();
  const staged: StagedQueueRow[] = [];
  for (const doc of runsSnap.docs) {
    const data = doc.data() as Record<string, unknown>;
    {
      const cs = data.consensusSummary as { overallConsensusScore?: unknown } | undefined;
      // Phase FIRST-ADMIN-C6: was a per-document dump of another tenant's runId,
      // consensus score, governance status and reasons, on every queue load —
      // including the admin_global branch, which activates at first
      // GOVERNANCE_ADMIN enrollment. Retained as a debug-level shape signal.
      logger.debug("[governance/queue] run doc shape", {
        hasConsensusScore: data.consensusScore !== undefined,
        hasSummaryScore: cs?.overallConsensusScore !== undefined,
        hasGovernanceStatus: data.governanceStatus !== undefined,
        governanceReasonCount: Array.isArray(data.governanceReasons) ? data.governanceReasons.length : 0,
      });
    }
    if (!visibleSet.has(String(data.userId ?? ""))) continue;
    const createdMs = researchCreatedMs(data);
    if (!createdMs || createdMs < queueCutoffMs) continue;
    if (!filterRowForQueue(data, statusFilter, "runs")) continue;
    staged.push({
      sortKey: firestoreMillis(data.createdAt),
      kind: "research",
      docId: doc.id,
      data,
      rowUid: String(data.userId ?? ""),
      docEmail: typeof data.userEmail === "string" ? data.userEmail : undefined,
    });
  }
  return { staged, snapSize: runsSnap.size };
}

async function loadRunsStagedGlobalQueue(
  fetchLimit: number,
  queueCutoffMs: number,
  statusFilter: string
): Promise<{ staged: StagedQueueRow[]; snapSize: number }> {
  if (!adminDb) throw new Error("no db");
  const cap = Math.min(150, Math.max(fetchLimit * 4, 60));
  let runsSnap;
  try {
    runsSnap = await adminDb
      .collection("runs")
      .orderBy("createdAt", "desc")
      .limit(cap)
      .select(...RUN_QUEUE_FIELDS)
      .get();
  } catch (e) {
    console.warn("[governance/queue] global runs orderBy(createdAt) failed:", e);
    runsSnap = await adminDb.collection("runs").limit(cap).select(...RUN_QUEUE_FIELDS).get();
  }
  const staged: StagedQueueRow[] = [];
  for (const doc of runsSnap.docs) {
    const data = doc.data() as Record<string, unknown>;
    {
      const cs = data.consensusSummary as { overallConsensusScore?: unknown } | undefined;
      // Phase FIRST-ADMIN-C6: was a per-document dump of another tenant's runId,
      // consensus score, governance status and reasons, on every queue load —
      // including the admin_global branch, which activates at first
      // GOVERNANCE_ADMIN enrollment. Retained as a debug-level shape signal.
      logger.debug("[governance/queue] run doc shape", {
        hasConsensusScore: data.consensusScore !== undefined,
        hasSummaryScore: cs?.overallConsensusScore !== undefined,
        hasGovernanceStatus: data.governanceStatus !== undefined,
        governanceReasonCount: Array.isArray(data.governanceReasons) ? data.governanceReasons.length : 0,
      });
    }
    const createdMs = researchCreatedMs(data);
    if (!createdMs || createdMs < queueCutoffMs) continue;
    if (!filterRowForQueue(data, statusFilter, "runs")) continue;
    staged.push({
      sortKey: firestoreMillis(data.createdAt),
      kind: "research",
      docId: doc.id,
      data,
      rowUid: String(data.userId ?? ""),
      docEmail: typeof data.userEmail === "string" ? data.userEmail : undefined,
    });
  }
  return { staged, snapSize: runsSnap.size };
}

async function loadVerificationsStagedGlobalQueue(
  fetchLimit: number,
  queueCutoffMs: number,
  statusFilter: string
): Promise<{ staged: StagedQueueRow[]; docsRead: number; perOwnerLimit: number }> {
  if (!adminDb) throw new Error("no db");
  const cap = Math.min(150, Math.max(fetchLimit * 4, 60));
  let verSnap;
  try {
    verSnap = await adminDb
      .collection("verifications")
      .orderBy("timestamp", "desc")
      .limit(cap)
      .select(...VER_QUEUE_FIELDS)
      .get();
  } catch (e1) {
    try {
      console.warn("[governance/queue] global verifications orderBy(timestamp) failed, trying createdAt:", e1);
      verSnap = await adminDb
        .collection("verifications")
        .orderBy("createdAt", "desc")
        .limit(cap)
        .select(...VER_QUEUE_FIELDS)
        .get();
    } catch (e2) {
      console.warn("[governance/queue] global verifications orderBy(createdAt) failed:", e2);
      verSnap = await adminDb.collection("verifications").limit(cap).select(...VER_QUEUE_FIELDS).get();
    }
  }
  const staged: StagedQueueRow[] = [];
  for (const doc of verSnap.docs) {
    const data = doc.data() as Record<string, unknown>;
    // TEAM-VERIFICATION-PARITY-R1 — never stage a Workspace-bound Claim.
    if (isWorkspaceBoundVerificationArtifact(data)) continue;
    if (!isClaimVerificationRow(data)) continue;
    const rowUid = ownerUidFromVerificationDoc(data);
    if (!rowUid) continue;
    const vMs = verificationTimeMs(data);
    if (!vMs || vMs < queueCutoffMs) continue;
    if (!filterRowForQueue(data, statusFilter, "verifications")) continue;
    const sortKey =
      firestoreMillis(data.timestamp) || firestoreMillis(data.createdAt) || firestoreMillis(data.verifiedAt);
    staged.push({
      sortKey,
      kind: "verification",
      docId: doc.id,
      data,
      rowUid,
      docEmail: typeof data.userEmail === "string" ? data.userEmail : undefined,
    });
  }
  return { staged, docsRead: verSnap.size, perOwnerLimit: cap };
}

async function loadVerificationsStagedForQueue(
  visibleUserIds: string[],
  visibleSet: Set<string>,
  fetchLimit: number,
  queueCutoffMs: number,
  statusFilter: string
): Promise<{ staged: StagedQueueRow[]; docsRead: number; perOwnerLimit: number }> {
  const { docs: verDocs, perOwnerLimit } = await fetchVerificationDocsForOwners(visibleUserIds, fetchLimit);
  const staged: StagedQueueRow[] = [];
  for (const doc of verDocs) {
    const data = doc.data() as Record<string, unknown>;
    // TEAM-VERIFICATION-PARITY-R1 — never stage a Workspace-bound Claim.
    if (isWorkspaceBoundVerificationArtifact(data)) continue;
    if (!isClaimVerificationRow(data)) continue;
    const rowUid = ownerUidFromVerificationDoc(data);
    if (!rowUid || !visibleSet.has(rowUid)) continue;
    const vMs = verificationTimeMs(data);
    if (!vMs || vMs < queueCutoffMs) continue;
    if (!filterRowForQueue(data, statusFilter, "verifications")) continue;
    const sortKey =
      firestoreMillis(data.timestamp) || firestoreMillis(data.createdAt) || firestoreMillis(data.verifiedAt);
    staged.push({
      sortKey,
      kind: "verification",
      docId: doc.id,
      data,
      rowUid,
      docEmail: typeof data.userEmail === "string" ? data.userEmail : undefined,
    });
  }
  return { staged, docsRead: verDocs.length, perOwnerLimit };
}

async function fetchVideoDocsForOwners(
  visibleUserIds: string[],
  fetchLimit: number
): Promise<{ docs: QueryDocumentSnapshot[]; perOwnerLimit: number }> {
  if (!adminDb) throw new Error("no db");
  const col = adminDb.collection("videoVerifications");
  const perOwnerLimit = Math.min(
    25,
    Math.max(12, Math.ceil(fetchLimit / Math.max(1, visibleUserIds.length)) + 4)
  );
  const snaps = await Promise.all(
    visibleUserIds.map((ownerId) =>
      col.where("userId", "==", ownerId).select(...VIDEO_QUEUE_FIELDS).limit(perOwnerLimit).get()
    )
  );
  const byId = new Map<string, QueryDocumentSnapshot>();
  for (const s of snaps) {
    for (const d of s.docs) {
      byId.set(d.id, d);
    }
  }
  return { docs: [...byId.values()], perOwnerLimit };
}

async function loadVideoStagedGlobalQueue(
  fetchLimit: number,
  queueCutoffMs: number,
  statusFilter: string
): Promise<{ staged: StagedQueueRow[]; docsRead: number; perOwnerLimit: number }> {
  if (!adminDb) throw new Error("no db");
  const cap = Math.min(150, Math.max(fetchLimit * 4, 60));
  let vidSnap;
  try {
    vidSnap = await adminDb
      .collection("videoVerifications")
      .orderBy("timestamp", "desc")
      .limit(cap)
      .select(...VIDEO_QUEUE_FIELDS)
      .get();
  } catch (e1) {
    console.warn("[governance/queue] global videoVerifications orderBy(timestamp) failed:", e1);
    vidSnap = await adminDb.collection("videoVerifications").limit(cap).select(...VIDEO_QUEUE_FIELDS).get();
  }
  const staged: StagedQueueRow[] = [];
  for (const doc of vidSnap.docs) {
    const data = doc.data() as Record<string, unknown>;
    // TEAM-VERIFICATION-PARITY-R1 — never stage a Workspace-bound Video.
    if (isWorkspaceBoundVerificationArtifact(data)) continue;
    if (!isVideoVerificationRow(data)) continue;
    const rowUid = String(data.userId ?? "").trim();
    if (!rowUid) continue;
    const vMs = firestoreMillis(data.timestamp);
    if (!vMs || vMs < queueCutoffMs) continue;
    if (!filterRowForQueue(data, statusFilter, "videoVerifications")) continue;
    const sortKey = firestoreMillis(data.timestamp);
    staged.push({
      sortKey,
      kind: "video",
      docId: doc.id,
      data,
      rowUid,
      docEmail: typeof data.userEmail === "string" ? data.userEmail : undefined,
    });
  }
  return { staged, docsRead: vidSnap.size, perOwnerLimit: cap };
}

async function loadVideoStagedForQueue(
  visibleUserIds: string[],
  visibleSet: Set<string>,
  fetchLimit: number,
  queueCutoffMs: number,
  statusFilter: string
): Promise<{ staged: StagedQueueRow[]; docsRead: number; perOwnerLimit: number }> {
  const { docs: vidDocs, perOwnerLimit } = await fetchVideoDocsForOwners(visibleUserIds, fetchLimit);
  const staged: StagedQueueRow[] = [];
  for (const doc of vidDocs) {
    const data = doc.data() as Record<string, unknown>;
    // TEAM-VERIFICATION-PARITY-R1 — never stage a Workspace-bound Video.
    if (isWorkspaceBoundVerificationArtifact(data)) continue;
    if (!isVideoVerificationRow(data)) continue;
    const rowUid = String(data.userId ?? "").trim();
    if (!rowUid || !visibleSet.has(rowUid)) continue;
    const vMs = firestoreMillis(data.timestamp);
    if (!vMs || vMs < queueCutoffMs) continue;
    if (!filterRowForQueue(data, statusFilter, "videoVerifications")) continue;
    const sortKey = firestoreMillis(data.timestamp);
    staged.push({
      sortKey,
      kind: "video",
      docId: doc.id,
      data,
      rowUid,
      docEmail: typeof data.userEmail === "string" ? data.userEmail : undefined,
    });
  }
  return { staged, docsRead: vidDocs.length, perOwnerLimit };
}

/** Max concurrent Firestore queries for the complete pending queue (roadmap 4.2b). */
const PENDING_QUERY_CONCURRENCY = 8;

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Roadmap 4.2b (Q1 + Q2 + Q3) — the COMPLETE pending queue for an assigners-
 * scoped reviewer.
 *
 * For every assigned owner and every requested collection, one equality query:
 * `userId == owner` AND `governanceStatus == "needs_review"`. Deliberately:
 * - no lookback window (a pending item never ages out — Q1);
 * - no limit and no orderBy, so nothing is cut before eligibility filtering, and
 *   no row is silently dropped for lacking the ordering field (Q2). Rows are
 *   sorted in memory with the same timestamp fallbacks as the history loaders;
 *   a row with no usable timestamp sorts last instead of disappearing;
 * - no cross-owner `in`, so there is no 30-owner ceiling (Q3); per-owner
 *   queries run with bounded concurrency (PENDING_QUERY_CONCURRENCY).
 * Equality-only queries on these two fields are served by the existing
 * indexes; no new index is required.
 *
 * Every row then passes the SAME containment checks as the history loaders
 * (Workspace-bound Claims/Videos never staged; claim/video type checks; owner
 * re-checked against the visible set), and Research rows still go through the
 * shared Workspace-integrity filter downstream. The route's `total` is
 * computed after all of that, so it is the exact eligible population.
 *
 * Contract boundary: a document with no valid `governanceStatus` (legacy, or a
 * failed evaluation) cannot match the equality filter and is outside the
 * evaluated-governance queue — excluded deterministically, never shown as an
 * invisible "needs review".
 */
async function loadPendingStagedForOwners(
  visibleUserIds: string[],
  visibleSet: Set<string>,
  runType: string
): Promise<{ staged: StagedQueueRow[]; runsRead: number; verRead: number; videoRead: number }> {
  if (!adminDb) throw new Error("no db");
  const db = adminDb;
  type Job = { owner: string; kind: StagedQueueRow["kind"] };
  const kinds: StagedQueueRow["kind"][] =
    runType === "research" ? ["research"] : runType === "verification" ? ["verification"] : runType === "video" ? ["video"] : ["research", "verification", "video"];
  const jobs: Job[] = visibleUserIds.flatMap((owner) => kinds.map((kind) => ({ owner, kind })));

  const results = await mapWithConcurrency(jobs, PENDING_QUERY_CONCURRENCY, async (job) => {
    const collection = job.kind === "research" ? "runs" : job.kind === "verification" ? "verifications" : "videoVerifications";
    const fields = job.kind === "research" ? RUN_QUEUE_FIELDS : job.kind === "verification" ? VER_QUEUE_FIELDS : VIDEO_QUEUE_FIELDS;
    const snap = await db
      .collection(collection)
      .where("userId", "==", job.owner)
      .where("governanceStatus", "==", "needs_review")
      .select(...fields)
      .get();
    return { job, docs: snap.docs };
  });

  const staged: StagedQueueRow[] = [];
  let runsRead = 0;
  let verRead = 0;
  let videoRead = 0;
  for (const { job, docs } of results) {
    for (const doc of docs) {
      const data = doc.data() as Record<string, unknown>;
      if (job.kind === "research") {
        runsRead++;
        const rowUid = String(data.userId ?? "").trim();
        if (!visibleSet.has(rowUid)) continue;
        if (!filterRowForQueue(data, "needs_review", "runs")) continue;
        staged.push({
          sortKey: researchCreatedMs(data),
          kind: "research",
          docId: doc.id,
          data,
          rowUid,
          docEmail: typeof data.userEmail === "string" ? data.userEmail : undefined,
        });
      } else if (job.kind === "verification") {
        verRead++;
        // TEAM-VERIFICATION-PARITY-R1 — never stage a Workspace-bound Claim.
        if (isWorkspaceBoundVerificationArtifact(data)) continue;
        if (!isClaimVerificationRow(data)) continue;
        const rowUid = ownerUidFromVerificationDoc(data);
        if (!rowUid || !visibleSet.has(rowUid)) continue;
        if (!filterRowForQueue(data, "needs_review", "verifications")) continue;
        staged.push({
          sortKey: verificationTimeMs(data),
          kind: "verification",
          docId: doc.id,
          data,
          rowUid,
          docEmail: typeof data.userEmail === "string" ? data.userEmail : undefined,
        });
      } else {
        videoRead++;
        // TEAM-VERIFICATION-PARITY-R1 — never stage a Workspace-bound Video.
        if (isWorkspaceBoundVerificationArtifact(data)) continue;
        if (!isVideoVerificationRow(data)) continue;
        const rowUid = String(data.userId ?? "").trim();
        if (!rowUid || !visibleSet.has(rowUid)) continue;
        if (!filterRowForQueue(data, "needs_review", "videoVerifications")) continue;
        staged.push({
          sortKey: firestoreMillis(data.timestamp),
          kind: "video",
          docId: doc.id,
          data,
          rowUid,
          docEmail: typeof data.userEmail === "string" ? data.userEmail : undefined,
        });
      }
    }
  }
  return { staged, runsRead, verRead, videoRead };
}

export async function GET(request: NextRequest) {
  if (!adminDb) {
    return NextResponse.json(
      { ok: false, error: { code: "internal_error", message: "Database unavailable" } },
      { status: 500 }
    );
  }

  const t0 = Date.now();

  const resolved = await resolveGovernanceRequestUser(request, { route: "GET /api/governance/queue" });
  if (!resolved.ok) return governanceAuthDenialResponse(resolved.status);

  // Phase FIRST-ADMIN-C6 — NO EMAIL-DERIVED GOVERNANCE PATH IN THIS ROUTE.
  //
  // This route previously computed `isGovernanceAdminEmail(resolved.email)` for
  // a diagnostic. The membership answer was honest (the address came from the
  // live record), but keeping the predicate and an address in scope here left a
  // one-line seam: an adversarial mutation re-deriving
  // `visibleUserIds = null` from that email survived the entire suite. Governance
  // authority has exactly one source — the uid-only resolver below — so the
  // predicate is no longer imported here at all and cannot be reached.
  //
  // The caller's effective scope is reported by the authoritative scoping
  // decision logged further down; only the CONFIG SHAPE is reported here, never
  // its contents and never an address.
  console.log(`[governance] governance-config ${governanceAdminListShapeForLog()}`);

  const { searchParams } = request.nextUrl;
  const limitRawEarly = parseInt(searchParams.get("limit") ?? "15", 10);
  const limitEarly = Number.isFinite(limitRawEarly) ? Math.min(50, Math.max(1, limitRawEarly)) : 15;
  const offsetRawEarly = parseInt(searchParams.get("offset") ?? "0", 10);
  const offsetEarly = Number.isFinite(offsetRawEarly) && offsetRawEarly >= 0 ? offsetRawEarly : 0;

  const tVis0 = Date.now();
  const vis = await resolveGovernanceVisibleUserIdsCached(resolved.uid);
  console.log(`[governance/queue] Visibility: ${Date.now() - tVis0}ms`);
  if (!vis.ok) {
    if (vis.kind === "plan_required") {
      return governanceQueuePlanForbiddenResponse();
    }
    return NextResponse.json(
      { ok: false, error: { code: "internal_error", message: "Database unavailable" } },
      { status: 500 }
    );
  }

  let { visibleUserIds, queueScope } = vis;

  if (visibleUserIds !== null) {
    const self = resolved.uid.trim();
    visibleUserIds = [...new Set(visibleUserIds.map((id) => id.trim()).filter((id) => id && id !== self))];
    console.log(
      `[governance/queue] Reviewer scope resolved: ${visibleUserIds.length} owner(s), excluding own runs`
    );
  }

  if (visibleUserIds !== null && visibleUserIds.length === 0) {
    return NextResponse.json({
      ok: true,
      runs: [],
      total: 0,
      offset: offsetEarly,
      limit: limitEarly,
      queueScope,
    });
  }

  if (visibleUserIds === null) {
    console.log("[governance/queue] Admin: global queue (recent runs + verifications + video)");
  } else {
    console.log(
      `[governance/queue] Querying owner-scoped collections for ${visibleUserIds.length} owner(s)`
    );
  }

  const statusFilter = searchParams.get("status") ?? "needs_review";
  if (!["needs_review", "blocked", "approved", "all"].includes(statusFilter)) {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "validation_error",
          message: "Invalid status",
          fields: { status: 'Must be "needs_review", "blocked", "approved", or "all"' },
        },
      },
      { status: 400 }
    );
  }

  const runType = searchParams.get("runType") ?? "all";
  if (!["research", "verification", "video", "all"].includes(runType)) {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "validation_error",
          message: "Invalid runType",
          fields: { runType: 'Must be "research", "verification", "video", or "all"' },
        },
      },
      { status: 400 }
    );
  }

  const limit = limitEarly;
  const offset = offsetEarly;

  const fetchLimit = Math.min(50, Math.max(25, offset + limit * 2));

  const ownerProfileCache = new Map<string, OwnerProfileCacheEntry>();
  const merged: Array<{ sortKey: number; summary: RunSummary }> = [];
  const queueCutoffMs = Date.now() - QUEUE_LOOKBACK_MS;
  const visibleSet = visibleUserIds === null ? new Set<string>() : new Set(visibleUserIds.filter(Boolean));
  // Roadmap 4.2b — the approved/blocked/all HISTORY snapshot is intentionally
  // bounded and keeps its previous owner bound (30, the Firestore `in` limit its
  // research query uses). The pending queue (`status=needs_review`) uses the
  // complete owner set instead.
  const HISTORY_OWNER_BOUND = 30;
  const historyOwners = visibleUserIds === null ? null : visibleUserIds.slice(0, HISTORY_OWNER_BOUND);

  try {
    let runsSnapSize = 0;
    let verSnapSize = 0;
    let videoSnapSize = 0;

    const tFs0 = Date.now();
    let staged: StagedQueueRow[] = [];

    try {
      if (visibleUserIds !== null && statusFilter === "needs_review") {
        const pRes = await loadPendingStagedForOwners(visibleUserIds, visibleSet, runType);
        runsSnapSize = pRes.runsRead;
        verSnapSize = pRes.verRead;
        videoSnapSize = pRes.videoRead;
        staged.push(...pRes.staged);
      } else if (visibleUserIds === null) {
        if (runType === "all") {
          const [rRes, vRes, vidRes] = await Promise.all([
            loadRunsStagedGlobalQueue(fetchLimit, queueCutoffMs, statusFilter),
            loadVerificationsStagedGlobalQueue(fetchLimit, queueCutoffMs, statusFilter),
            loadVideoStagedGlobalQueue(fetchLimit, queueCutoffMs, statusFilter),
          ]);
          runsSnapSize = rRes.snapSize;
          verSnapSize = vRes.docsRead;
          videoSnapSize = vidRes.docsRead;
          staged.push(...rRes.staged, ...vRes.staged, ...vidRes.staged);
        } else if (runType === "research") {
          const rRes = await loadRunsStagedGlobalQueue(fetchLimit, queueCutoffMs, statusFilter);
          runsSnapSize = rRes.snapSize;
          staged.push(...rRes.staged);
        } else if (runType === "verification") {
          const vRes = await loadVerificationsStagedGlobalQueue(fetchLimit, queueCutoffMs, statusFilter);
          verSnapSize = vRes.docsRead;
          staged.push(...vRes.staged);
        } else {
          const vidRes = await loadVideoStagedGlobalQueue(fetchLimit, queueCutoffMs, statusFilter);
          videoSnapSize = vidRes.docsRead;
          staged.push(...vidRes.staged);
        }
      } else if (runType === "all") {
        const [rRes, vRes, vidRes] = await Promise.all([
          loadRunsStagedForQueue(historyOwners!, visibleSet, fetchLimit, queueCutoffMs, statusFilter),
          loadVerificationsStagedForQueue(historyOwners!, visibleSet, fetchLimit, queueCutoffMs, statusFilter),
          loadVideoStagedForQueue(historyOwners!, visibleSet, fetchLimit, queueCutoffMs, statusFilter),
        ]);
        runsSnapSize = rRes.snapSize;
        verSnapSize = vRes.docsRead;
        videoSnapSize = vidRes.docsRead;
        staged.push(...rRes.staged, ...vRes.staged, ...vidRes.staged);
        if (process.env.NODE_ENV !== "production") {
          console.log(`[governance/queue] Verifications perOwner cap used (parallel branch)`, {
            perOwnerLimit: vRes.perOwnerLimit,
            docsRead: vRes.docsRead,
          });
          console.log(`[governance/queue] Video perOwner cap (parallel branch)`, {
            perOwnerLimit: vidRes.perOwnerLimit,
            docsRead: vidRes.docsRead,
          });
        }
      } else if (runType === "research") {
        const rRes = await loadRunsStagedForQueue(
          historyOwners!,
          visibleSet,
          fetchLimit,
          queueCutoffMs,
          statusFilter
        );
        runsSnapSize = rRes.snapSize;
        staged.push(...rRes.staged);
      } else if (runType === "verification") {
        const vRes = await loadVerificationsStagedForQueue(
          historyOwners!,
          visibleSet,
          fetchLimit,
          queueCutoffMs,
          statusFilter
        );
        verSnapSize = vRes.docsRead;
        staged.push(...vRes.staged);
        if (process.env.NODE_ENV !== "production") {
          console.log(`[governance/queue] Verifications perOwner cap`, {
            perOwnerLimit: vRes.perOwnerLimit,
            docsRead: vRes.docsRead,
          });
        }
      } else {
        const vidRes = await loadVideoStagedForQueue(
          historyOwners!,
          visibleSet,
          fetchLimit,
          queueCutoffMs,
          statusFilter
        );
        videoSnapSize = vidRes.docsRead;
        staged.push(...vidRes.staged);
        if (process.env.NODE_ENV !== "production") {
          console.log(`[governance/queue] Video perOwner cap`, {
            perOwnerLimit: vidRes.perOwnerLimit,
            docsRead: vidRes.docsRead,
          });
        }
      }
    } catch (err: unknown) {
      logFirestoreError("runs_or_verifications", err);
      if (isFirestoreIndexError(err)) {
        return indexRequiredResponse();
      }
      return NextResponse.json(
        { ok: false, error: { code: "query_failed", message: "Failed to load governance queue." } },
        { status: 500 }
      );
    }
    console.log(`[governance/queue] Firestore: ${Date.now() - tFs0}ms`);

    // Phase 4B — Mandatory Workspace Integrity. This route's own visibility
    // model (support-admin global, or per-owner `resolveGovernanceVisibleUserIds`)
    // is an existing Layer-B grant, not an exemption from Layer A — a
    // corrupted Workspace-bound run must not disclose its (truncated)
    // question/content here merely because the requester can see it under
    // that model. Only "research" rows come from the `runs` collection and
    // can carry a `workspaceId`; verification/video rows are unaffected.
    // Batched per distinct owner, never one lookup per row.
    {
      const validateWorkspace = createRunWorkspaceIntegrityBatch();
      const researchRows = staged.filter((s) => s.kind === "research");
      const integrityResults = await Promise.all(researchRows.map((s) => validateWorkspace(s.data)));
      const invalidDocIds = new Set<string>();
      for (let i = 0; i < researchRows.length; i++) {
        if (integrityResults[i].classification === "invalid") {
          invalidDocIds.add(researchRows[i].docId);
          logger.warn("[governance/queue] workspace_run_integrity_failed", { runId: researchRows[i].docId, reason: (integrityResults[i] as { reason: string }).reason });
        }
      }
      if (invalidDocIds.size > 0) {
        staged = staged.filter((s) => !(s.kind === "research" && invalidDocIds.has(s.docId)));
      }
    }

    const tProc0 = Date.now();
    await prefetchOwnerProfilesForQueue(
      staged.map((s) => s.rowUid),
      ownerProfileCache
    );
    for (const s of staged) {
      const { email: rowEmail, ownerAssignedReviewerAt } = resolveQueueOwnerContextSync(
        s.rowUid,
        s.docEmail,
        resolved.uid,
        ownerProfileCache
      );
      const summary =
        s.kind === "research"
          ? summarizeResearch(s.docId, s.data, rowEmail)
          : s.kind === "verification"
            ? summarizeVerification(s.docId, s.data, rowEmail)
            : summarizeVideo(s.docId, s.data, rowEmail);
      if (ownerAssignedReviewerAt) summary.ownerAssignedReviewerAt = ownerAssignedReviewerAt;
      merged.push({ sortKey: s.sortKey, summary });
    }
    console.log(`[governance/queue] Processing: ${Date.now() - tProc0}ms`);

    // Ties (including rows with no usable timestamp, sortKey 0) are broken by
    // document identity so the order — and therefore every page — is stable.
    merged.sort(
      (a, b) =>
        b.sortKey - a.sortKey ||
        `${a.summary.collection}/${a.summary.runId}`.localeCompare(`${b.summary.collection}/${b.summary.runId}`)
    );

    // Final safety: never return the current user's own runs in the review queue
    const filteredMerged = merged.filter((m) => m.summary.userId !== resolved.uid);

    const total = filteredMerged.length;
    const runs = await bindResearchRowsToCurrentContent(filteredMerged.slice(offset, offset + limit).map((m) => m.summary));

    console.log(
      `[governance/queue] Firestore: ${runsSnapSize} research docs, ${verSnapSize} verification docs, ${videoSnapSize} video docs read; ` +
        `${filteredMerged.length} rows after 7d + status filters ` +
        (visibleUserIds === null
          ? "(global admin; viewer's own runs excluded)"
          : `for ${visibleUserIds.length} scoped owner(s)`) +
        ` (cutoff ${new Date(queueCutoffMs).toISOString()})`
    );
    console.log(`[governance/queue] Total: ${Date.now() - t0}ms`);

    return NextResponse.json({
      ok: true,
      runs,
      total,
      offset,
      limit,
      queueScope,
    });
  } catch (e: unknown) {
    logFirestoreError("queue outer", e);
    const msg = e instanceof Error ? e.message : "Queue query failed";
    return NextResponse.json(
      { ok: false, error: { code: "internal_error", message: msg } },
      { status: 500 }
    );
  }
}
