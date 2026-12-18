/**
 * HTTP API route (teams/runs): server handler, auth, and JSON responses.
 */

import { teamReviewDecisionVersionState } from "@/lib/governance/teamReviewDecisionVersion";
import { readTeamRunDecisionBinding, teamRunDecisionMadeByRecordOwner, type TeamRunDecisionBinding } from "@/lib/governance/teamRunDecisionIntegrity";
import type { GovernanceVersionState } from "@/lib/governance/approvalPresentation";
import { NextRequest, NextResponse } from "next/server";
import type { DocumentReference, DocumentSnapshot, Firestore } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase/admin";
import {
  getRequestUid,
  loadUserAndTeam,
  memberRole,
  isTeamAdmin,
} from "@/lib/teams/teamApiAuth";
import { logger } from "@/lib/logger";
import { storedRunConsensusIndependence, type StoredConsensusIndependence } from "@/lib/panel/independentVoices";
import { storedVerificationConsensusIndependence } from "@/lib/panel/storedVerificationIndependence";
import { storedClaimConsensusBasis, type ClaimConsensusBasis } from "@/lib/verification/claimStatementBasisSources";
import {
  classifyTeamRunRow,
  parseTeamRunListFilters,
  applyTeamRunListFilters,
  sortTeamRunListItems,
  paginateTeamRunListItems,
  TeamRunListItemV1,
  AdaptiveTeamRunListItemV1,
  LegacyTeamRunListItemV1,
} from "@/lib/governance/teamRunListContract";
import {
  enrichLegacyTeamRunListItem,
  applyLegacyConsensusIndependence,
  enrichAdaptiveTeamRunListItem,
  EnrichedTeamRunListItemV1,
  EnrichedTeamRunListResponseV1,
} from "@/lib/governance/teamReviewQueueEnrichment";
import { parseGovernanceRecord } from "@/lib/adaptiveSchema/governanceRecordParser";
import { parseAdaptiveHumanReviewPanel, AdaptiveHumanReviewPanelV1 } from "@/lib/governance/adaptiveHumanReviewPanel";
import { parseAdaptiveHumanReviewVote, buildAdaptiveHumanReviewVoteId, AdaptiveHumanReviewVoteV1 } from "@/lib/governance/adaptiveHumanReviewVote";
import type { AdaptiveHumanReviewAssignmentV1 } from "@/lib/governance/adaptiveHumanReviewAssignment";
import type { GovernanceRecordV1 } from "@/lib/adaptiveSchema/governanceRecord";
import { resolveReviewerDisplayNames, UNKNOWN_REVIEWER_LABEL } from "@/lib/governance/reviewerIdentity";
import { resolveLegacyReadDomain, teamRunRowIsInLegacyReadDomain } from "@/lib/governance/legacyReviewReadDomain";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function tsMillis(t: unknown): number {
  if (t && typeof t === "object" && "toMillis" in t && typeof (t as { toMillis: () => number }).toMillis === "function") {
    return (t as { toMillis: () => number }).toMillis();
  }
  return 0;
}

/** Firestore teamRuns row + client sort key (spread doc fields). */
type TeamRunListRow = {
  id: string;
  timestamp: number;
  userId?: string;
  type?: string;
  policyFlags?: string[];
  humanDecision?: unknown;
  [key: string]: unknown;
};

/**
 * Review Page Reviewer Display — batches an arbitrary set of document
 * reads into `db.getAll()` calls, chunked at 10 (matching the precedent
 * already established in `app/api/admin/runs/route.ts` and
 * `lib/governance/reviewerIdentity.ts` for the identical "many unrelated
 * doc reads, one round-trip" shape). A whole-chunk read failure degrades
 * every ref in that chunk to `undefined` (never found) rather than
 * failing the entire page — a temporary governance-data outage must never
 * take down the whole review queue, only omit enrichment for the affected
 * rows (queue items themselves came from the already-successful `teamRuns`
 * query and are never dropped because of this).
 */
type BatchReadResult = { snap: DocumentSnapshot | undefined; failed: boolean };

async function batchGetAll(db: Firestore, refs: DocumentReference[]): Promise<BatchReadResult[]> {
  if (refs.length === 0) return [];
  const CHUNK_SIZE = 10;
  const results: BatchReadResult[] = [];
  for (let i = 0; i < refs.length; i += CHUNK_SIZE) {
    const chunk = refs.slice(i, i + CHUNK_SIZE);
    try {
      const snaps = await db.getAll(...chunk);
      results.push(...snaps.map((snap) => ({ snap, failed: false })));
    } catch (err) {
      logger.warn("[teams/runs] Batched governance-enrichment read failed for a chunk; degrading affected rows", {
        chunkSize: chunk.length,
        errorMessage: err instanceof Error ? err.message : "unknown_error",
      });
      results.push(...chunk.map(() => ({ snap: undefined, failed: true })));
    }
  }
  return results;
}

/**
 * Review Page Reviewer Display — enriches a PAGE of already-classified,
 * already-paginated list items with canonical reviewer/assignment/panel
 * detail, bounded to exactly the rows being returned (never the full
 * team's history). Every multi-row read (runs/assignment/panel/votes/
 * identity) is batched into a small, fixed number of `db.getAll()` calls
 * regardless of page size — never one Firestore read per row per field,
 * and never one identity read per reviewer per row (Step 12's explicit
 * requirement, mirroring PR #30's report-level fix).
 *
 * Never reads `teamRuns` fields as canonical for adaptive rows — the
 * adaptive item's own `teamRunId`/discovery data is already in hand from
 * the caller; this function only ever reads `runs/{runId}.governanceRecord`
 * and its subcollections. For legacy rows, `humanDecision.decidedBy` is
 * already present on the `TeamRunListItemV1` the caller passes in (no
 * extra read needed) — see teamReviewQueueEnrichment.ts for why `teamRuns`
 * IS canonical for that specific legacy sub-system.
 */
async function enrichPageItems(
  db: Firestore,
  pageItems: TeamRunListItemV1[],
  callerEmail: string | undefined,
  emailByUid: Map<string, string>,
  decisionBindingByTeamRunId: Map<string, TeamRunDecisionBinding>,
  decidedByRecordOwnerTeamRunIds: Set<string>
): Promise<EnrichedTeamRunListItemV1[]> {
  const adaptiveItems = pageItems.filter((i): i is AdaptiveTeamRunListItemV1 => i.kind === "adaptive");

  const runRefs = adaptiveItems.map((i) => db.collection("runs").doc(i.runId));
  const assignmentRefs = adaptiveItems.map((i) => db.collection("runs").doc(i.runId).collection("humanReviewAssignment").doc("current"));
  const panelRefs = adaptiveItems.map((i) => db.collection("runs").doc(i.runId).collection("humanReviewPanel").doc("current"));

  // Legacy research rows: the linked run's persisted per-model rows decide whether the row's stored consensus score may
  // be shown (≥ 2 independent executing models). A failed or missing read proves nothing → withheld as unverified.
  const legacyResearchRunIds = Array.from(
    new Set(pageItems.filter((i): i is LegacyTeamRunListItemV1 => i.kind === "legacy" && !!i.runId && i.consensusScore != null).map((i) => i.runId as string))
  );
  const legacyRunRefs = legacyResearchRunIds.map((runId) => db.collection("runs").doc(runId));
  // Legacy claim-verification rows (`verificationId`, no `runId`): the same rule from `verifications/{verificationId}`'s
  // persisted per-model rows (lib/panel/storedVerificationIndependence.ts) — never exempt. Same fail-closed handling.
  const legacyVerificationIds = Array.from(
    new Set(
      pageItems
        .filter((i): i is LegacyTeamRunListItemV1 => i.kind === "legacy" && !i.runId && !!i.verificationId && i.consensusScore != null)
        .map((i) => i.verificationId as string)
    )
  );
  const legacyVerificationRefs = legacyVerificationIds.map((id) => db.collection("verifications").doc(id));

  // legacy research rows carrying a team decision — the linked run decides whether that decision is proven
  // to concern an earlier version (it is never shown as verified for the current version).
  // a run already read in full for the consensus check above is reused, never read twice.
  const decidedLegacyResearchRunIds = Array.from(
    new Set(pageItems.filter((i): i is LegacyTeamRunListItemV1 => i.kind === "legacy" && !!i.runId && !!i.humanDecision).map((i) => i.runId as string))
  ).filter((runId) => !legacyResearchRunIds.includes(runId));
  const decidedLegacyRunRefs = decidedLegacyResearchRunIds.map((runId) => db.collection("runs").doc(runId));

  const [runSnaps, assignmentSnaps, panelSnaps, legacyRunSnaps, legacyVerificationSnaps, decidedLegacyRunSnaps] = await Promise.all([
    batchGetAll(db, runRefs),
    batchGetAll(db, assignmentRefs),
    batchGetAll(db, panelRefs),
    batchGetAll(db, legacyRunRefs),
    batchGetAll(db, legacyVerificationRefs),
    batchGetAll(db, decidedLegacyRunRefs),
  ]);
  const decidedLegacyRunById = new Map<string, Record<string, unknown> | null>();
  legacyResearchRunIds.forEach((runId, idx) => {
    const result = legacyRunSnaps[idx];
    decidedLegacyRunById.set(runId, !result.failed && result.snap?.exists ? ((result.snap.data() as Record<string, unknown>) ?? null) : null);
  });
  decidedLegacyResearchRunIds.forEach((runId, idx) => {
    const result = decidedLegacyRunSnaps[idx];
    decidedLegacyRunById.set(runId, !result.failed && result.snap?.exists ? ((result.snap.data() as Record<string, unknown>) ?? null) : null);
  });
  /** Latest projection time per run on this page (a newer projection proves the run was synthesised again). */
  const latestProjectionMsByRunId = new Map<string, number>();
  for (const i of pageItems) {
    if (i.kind !== "legacy" || !i.runId) continue;
    const ms = Date.parse(i.createdAt);
    if (Number.isFinite(ms) && ms > (latestProjectionMsByRunId.get(i.runId) ?? -Infinity)) latestProjectionMsByRunId.set(i.runId, ms);
  }
  const legacyIndependenceByRunId = new Map<string, StoredConsensusIndependence>();
  legacyResearchRunIds.forEach((runId, idx) => {
    const result = legacyRunSnaps[idx];
    if (result.failed || !result.snap?.exists) return;
    legacyIndependenceByRunId.set(runId, storedRunConsensusIndependence(result.snap.data() as Record<string, unknown> | undefined));
  });
  const legacyIndependenceByVerificationId = new Map<string, StoredConsensusIndependence>();
  // R5 (review record 16 F, MAJOR-1): the presented claim score's basis, from the SAME read and the same shared
  // statement basis as the governance queue (lib/verification/claimStatementBasisSources.ts). Presentation only.
  const legacyClaimBasisByVerificationId = new Map<string, ClaimConsensusBasis>();
  legacyVerificationIds.forEach((verificationId, idx) => {
    const result = legacyVerificationSnaps[idx];
    if (result.failed || !result.snap?.exists) return;
    const data = result.snap.data() as Record<string, unknown> | undefined;
    legacyIndependenceByVerificationId.set(verificationId, storedVerificationConsensusIndependence(data));
    const basis = storedClaimConsensusBasis(data);
    if (basis) legacyClaimBasisByVerificationId.set(verificationId, basis);
  });

  const governanceByRunId = new Map<string, GovernanceRecordV1 | null>();
  const assignmentByRunId = new Map<string, AdaptiveHumanReviewAssignmentV1 | null>();
  const panelByRunId = new Map<string, AdaptiveHumanReviewPanelV1 | null>();
  // Step 17 — tracks a genuine read failure (never "nothing configured")
  // per runId, so the UI can show "Review details unavailable" rather
  // than an indistinguishable "not assigned" state.
  const enrichmentFailedRunIds = new Set<string>();

  adaptiveItems.forEach((item, idx) => {
    const runResult = runSnaps[idx];
    if (runResult.failed) enrichmentFailedRunIds.add(item.runId);
    const parsedGov = parseGovernanceRecord(runResult.snap?.exists ? runResult.snap.data()?.governanceRecord : undefined);
    governanceByRunId.set(item.runId, parsedGov.ok ? parsedGov.record : null);

    const assignmentResult = assignmentSnaps[idx];
    if (assignmentResult.failed) enrichmentFailedRunIds.add(item.runId);
    assignmentByRunId.set(item.runId, assignmentResult.snap?.exists ? (assignmentResult.snap.data() as AdaptiveHumanReviewAssignmentV1) : null);

    const panelResult = panelSnaps[idx];
    if (panelResult.failed) enrichmentFailedRunIds.add(item.runId);
    const parsedPanel = parseAdaptiveHumanReviewPanel(panelResult.snap?.exists ? panelResult.snap.data() : undefined, { expectedRunId: item.runId });
    panelByRunId.set(item.runId, parsedPanel.status === "valid" ? parsedPanel.panel : null);
  });

  // Votes need each row's panel revision first (resolved above), so this
  // is a second batched pass — still one db.getAll() per chunk across
  // EVERY row's votes together, never per-row.
  const voteRefEntries: { runId: string; reviewerId: string; ref: DocumentReference }[] = [];
  for (const item of adaptiveItems) {
    const panel = panelByRunId.get(item.runId);
    if (!panel || panel.status === "cancelled") continue;
    const voteRevision = panel.status === "open" ? panel.revision : panel.revision - 1;
    for (const reviewerId of panel.reviewerUserIds) {
      const voteId = buildAdaptiveHumanReviewVoteId(voteRevision, reviewerId);
      voteRefEntries.push({ runId: item.runId, reviewerId, ref: db.collection("runs").doc(item.runId).collection("humanReviewVotes").doc(voteId) });
    }
  }
  const voteResults = await batchGetAll(db, voteRefEntries.map((v) => v.ref));
  const votesByRunId = new Map<string, AdaptiveHumanReviewVoteV1[]>();
  voteRefEntries.forEach((entry, idx) => {
    const result = voteResults[idx];
    if (result.failed) enrichmentFailedRunIds.add(entry.runId);
    if (!result.snap?.exists) return;
    const parsed = parseAdaptiveHumanReviewVote(result.snap.data(), { expectedRunId: entry.runId, expectedReviewerUserId: entry.reviewerId });
    if (parsed.status !== "valid") return;
    const arr = votesByRunId.get(entry.runId) ?? [];
    arr.push(parsed.vote);
    votesByRunId.set(entry.runId, arr);
  });

  // Collect every candidate uid across the WHOLE page (adaptive + legacy)
  // for exactly ONE batched identity resolution call — the specific fix
  // Step 12 requires, reusing the shared resolver unchanged.
  const candidateUids = new Set<string>();
  for (const item of pageItems) {
    if (item.kind === "legacy") {
      if (item.humanDecision?.decidedBy) candidateUids.add(item.humanDecision.decidedBy);
      continue;
    }
    const gov = governanceByRunId.get(item.runId);
    if (gov?.humanReview.reviewerId) candidateUids.add(gov.humanReview.reviewerId);
    const assignment = assignmentByRunId.get(item.runId);
    if (assignment?.assignedReviewerUserId) candidateUids.add(assignment.assignedReviewerUserId);
    if (assignment?.assignedByUserId) candidateUids.add(assignment.assignedByUserId);
    const panel = panelByRunId.get(item.runId);
    if (panel) {
      for (const reviewerId of panel.reviewerUserIds) candidateUids.add(reviewerId);
      if (panel.overrideByUserId) candidateUids.add(panel.overrideByUserId);
    }
  }

  const resolvedNames = await resolveReviewerDisplayNames(Array.from(candidateUids), emailByUid, callerEmail);
  const resolveDisplayName = async (uid: string) => resolvedNames.get(uid) ?? UNKNOWN_REVIEWER_LABEL;

  const enriched: EnrichedTeamRunListItemV1[] = [];
  for (const item of pageItems) {
    if (item.kind === "legacy") {
      const enrichedLegacy = await enrichLegacyTeamRunListItem(item, item.humanDecision?.decidedBy, resolveDisplayName);
      const presented = applyLegacyConsensusIndependence(
        enrichedLegacy,
        item.runId
          ? legacyIndependenceByRunId.get(item.runId) ?? null
          : item.verificationId
            ? legacyIndependenceByVerificationId.get(item.verificationId) ?? null
            : null
      );
      // Additive, claim rows only, and only when the score is presented (never on a withheld score).
      const basis = !item.runId && item.verificationId && !presented.consensusWithheld ? legacyClaimBasisByVerificationId.get(item.verificationId) : undefined;
      // `consensusBasis` is a presentation key beyond the lib/governance DTO type (which stays byte-identical).
      const withBasis: EnrichedTeamRunListItemV1 & { consensusBasis?: ClaimConsensusBasis } = basis ? { ...presented, consensusBasis: basis } : presented;
      // a presentation key beyond the DTO type — the version state of the team decision (never "verified"
      // for a research run; claim projections are single-version records).
      const withVersion: typeof withBasis & { humanDecisionVersionState?: GovernanceVersionState; humanDecisionByRecordOwner?: true } = item.humanDecision
        ? {
            ...withBasis,
            // the record's own owner recorded this decision: never an independent review.
            ...(decidedByRecordOwnerTeamRunIds.has(item.teamRunId) ? { humanDecisionByRecordOwner: true as const } : {}),
            humanDecisionVersionState: teamReviewDecisionVersionState({
              runId: item.runId,
              verificationId: item.verificationId,
              projectionCreatedAt: item.createdAt,
              run: item.runId ? decidedLegacyRunById.get(item.runId) ?? null : null,
              newerProjectionExists: !!item.runId && (latestProjectionMsByRunId.get(item.runId) ?? -Infinity) > Date.parse(item.createdAt),
              decisionBinding: decisionBindingByTeamRunId.get(item.teamRunId) ?? { bound: false },
            }),
          }
        : withBasis;
      enriched.push(withVersion);
    } else {
      const enrichedItem = await enrichAdaptiveTeamRunListItem(
        item,
        {
          governanceRecord: governanceByRunId.get(item.runId) ?? null,
          assignment: assignmentByRunId.get(item.runId) ?? null,
          panel: panelByRunId.get(item.runId) ?? null,
          votes: votesByRunId.get(item.runId) ?? [],
        },
        resolveDisplayName
      );
      if (enrichmentFailedRunIds.has(item.runId)) enrichedItem.enrichmentUnavailable = true;
      enriched.push(enrichedItem);
    }
  }
  return enriched;
}

export async function GET(req: NextRequest) {
  const uidOrRes = await getRequestUid(req);
  if (uidOrRes instanceof NextResponse) return uidOrRes;
  const uid = uidOrRes;

  if (!adminDb) {
    return NextResponse.json(
      { ok: false, error: { code: "internal_error", message: "Database unavailable." } },
      { status: 500 }
    );
  }

  const ctx = await loadUserAndTeam(uid);
  if (!ctx?.team) {
    return NextResponse.json(
      { ok: false, error: { code: "forbidden", message: "Team access required" } },
      { status: 403 }
    );
  }

  const { searchParams } = req.nextUrl;

  // ============================================
  // QUERY-ROUTING REDESIGN, PHASE 2A, STEP 7, PART E1 — versioned,
  // explicitly-discriminated list contract, opt-in via `?version=1`
  // (docs/governance-decision-receipts-design.md §25). The legacy,
  // untagged response below remains the default and is UNCHANGED — no
  // internal or external consumer of the default response has been
  // confirmed, so the default is not switched in this step (§25.10).
  // ============================================
  if (searchParams.get("version") === "1") {
    const filterResult = parseTeamRunListFilters(searchParams);
    if (!filterResult.ok) {
      return NextResponse.json(
        { ok: false, error: { code: "validation_error", message: `Invalid query parameter: ${filterResult.reason}` } },
        { status: 400 }
      );
    }
    const { filters } = filterResult;

    const role = memberRole(uid, ctx.team);
    const admin = isTeamAdmin(role);

    const snap = await adminDb.collection("teamRuns").where("teamId", "==", ctx.team.id).get();

    // Member-only scoping happens on RAW document data, before
    // classification/mapping — the mapped adaptive item never exposes
    // `userId` at all (§25.9), so scoping must not depend on the mapped
    // shape.
    const scopedDocs = admin ? snap.docs : snap.docs.filter((d) => d.data().userId === uid);

    // ============================================
    // PHASE 1 CROSS-AUTHORITY READ GUARD
    // ============================================
    // A Workspace-bound run is outside this surface's authority domain, for
    // reads exactly as PR #186 established for mutations. Excluded here on RAW
    // document data — before classification, before filtering, before
    // pagination and before `enrichPageItems()` — so an excluded row can never
    // reach a canonical panel/assignment/vote read or reviewer identity
    // resolution, and never contributes to `pagination.total` (a count is
    // itself information about a domain this caller cannot address).
    //
    // Deliberately AFTER member scoping: a non-admin's own rows are the only
    // ones that could ever be returned, so classifying the rest would cost
    // canonical reads for rows already dropped.
    const scopedRows = scopedDocs.map((d) => d.data());
    const readDomain = await resolveLegacyReadDomain(scopedRows);
    const eligibleDocs = scopedDocs.filter((d) => teamRunRowIsInLegacyReadDomain(d.data(), readDomain));

    const items: TeamRunListItemV1[] = [];
    for (const doc of eligibleDocs) {
      const result = classifyTeamRunRow(doc.id, doc.data());
      if (result.status === "valid") {
        items.push(result.item);
      } else {
        // Metadata-only — never the query, receipt conclusion, or any
        // other row content.
        logger.warn("[teams/runs] Skipped a malformed teamRuns row from the versioned list", {
          teamRunId: result.teamRunId,
          detectedKind: result.detectedKind,
        });
      }
    }

    // Roadmap 4.3b (D3) — list/detail authority parity. Every adaptive detail
    // route (`/api/teams/adaptive-runs/{runId}` and its history, review-panel,
    // assignment and votes reads) requires Team-admin authority, so a non-admin
    // member must not be offered adaptive review items they can never open.
    // Applied after classification (the same classifier decides the kind) and
    // before filtering/pagination/enrichment, so the items contribute nothing
    // to `pagination.total` and trigger no canonical review reads. Legacy items
    // and the unversioned response below are unchanged.
    const visibleItems = admin ? items : items.filter((item) => item.kind !== "adaptive");

    const filteredItems = applyTeamRunListFilters(visibleItems, filters);
    const sortedItems = sortTeamRunListItems(filteredItems);
    const { pageItems, pagination } = paginateTeamRunListItems(sortedItems, filters.page, filters.limit);

    // Review Page Reviewer Display — enrichment is bounded to exactly the
    // page being returned (never the full team's `teamRuns` history), and
    // is best-effort: a governance-enrichment failure never removes a row
    // from the queue or fails the whole request (see enrichPageItems'/
    // batchGetAll's own degrade-per-chunk behavior) — worst case a row's
    // reviewer/assignment/panel fields are simply absent, matching a
    // genuinely "not yet configured" row's own shape.
    const emailByUid = new Map((ctx.team.members ?? []).map((m) => [m.uid, m.email] as const));
    // Whether each stored legacy decision is bound to its record, read from the raw projection (the classified item
    // keeps only the decision's action, time and decider).
    const decisionBindingByTeamRunId = new Map(eligibleDocs.map((d) => [d.id, readTeamRunDecisionBinding(d.id, d.data())] as const));
    const decidedByRecordOwnerTeamRunIds = new Set(eligibleDocs.filter((d) => teamRunDecisionMadeByRecordOwner(d.data())).map((d) => d.id));
    const enrichedItems = await enrichPageItems(adminDb, pageItems, ctx.user?.email, emailByUid, decisionBindingByTeamRunId, decidedByRecordOwnerTeamRunIds);

    const response: EnrichedTeamRunListResponseV1 = {
      ok: true,
      version: 1,
      items: enrichedItems,
      pagination,
    };
    return NextResponse.json(response);
  }

  // ---- Legacy, unversioned response (unchanged) ----
  const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "20", 10) || 20));
  const typeFilter = searchParams.get("type") as "research" | "verification" | null;
  const flaggedOnly = searchParams.get("flagged") === "true";
  const userFilter = searchParams.get("userId");

  const role = memberRole(uid, ctx.team);
  const admin = isTeamAdmin(role);

  const snap = await adminDb.collection("teamRuns").where("teamId", "==", ctx.team.id).get();

  let rows: TeamRunListRow[] = snap.docs.map((d) => {
    const data = d.data();
    return {
      id: d.id,
      ...data,
      timestamp: tsMillis(data.timestamp),
    } as TeamRunListRow;
  });

  if (!admin) {
    rows = rows.filter((r) => r.userId === uid);
  }

  // Phase 1 Cross-Authority READ Guard — the same exclusion the versioned
  // contract above applies, repeated here because this default response is a
  // second, independent entry form into the identical `teamRuns` data. Guarding
  // only `?version=1` would leave the disclosure fully reachable. Applied
  // before `total`/pagination so hidden rows leak no count.
  const readDomain = await resolveLegacyReadDomain(rows);
  rows = rows.filter((r) => teamRunRowIsInLegacyReadDomain(r, readDomain));

  if (typeFilter === "research" || typeFilter === "verification") {
    rows = rows.filter((r) => r.type === typeFilter);
  }

  if (userFilter && admin) {
    rows = rows.filter((r) => r.userId === userFilter);
  }

  if (flaggedOnly) {
    rows = rows.filter((r) => {
      const flags = r.policyFlags;
      // a decision recorded by the record's own owner is never an independent review: the row stays flagged.
      return Array.isArray(flags) && flags.length > 0 && (!r.humanDecision || teamRunDecisionMadeByRecordOwner(r));
    });
  }

  rows.sort((a, b) => (b.timestamp as number) - (a.timestamp as number));

  const total = rows.length;
  const start = (page - 1) * limit;
  const pageRows = rows.slice(start, start + limit);

  return NextResponse.json({
    ok: true,
    runs: pageRows,
    total,
    page,
    limit,
    // Additive (existing fields unchanged): `humanDecision.action` in this unversioned response is the
    // RECORDED team action — it does not state whether an approval covers a research report's current version. The
    // versioned list (`?version=1`) carries `humanDecisionVersionState` for that.
    humanDecisionSemantics: "recorded_action_not_version_verified",
  });
}
