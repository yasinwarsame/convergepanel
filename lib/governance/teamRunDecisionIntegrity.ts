/**
 * Decision integrity for a legacy Team review decision (`teamRuns/{id}.humanDecision`).
 *
 * A Team administrator records one decision on one `teamRuns` projection. This module decides, from data the
 * caller has already read inside its transaction, whether a requested decision may be recorded, and builds the
 * stored decision together with the record version it was made on. Pure: no I/O, no clock, no randomness.
 *
 * Rules:
 *  - The request names the decision state it was made against (`expectedDecidedAt`: `null` for "no decision yet",
 *    or the current decision's `decidedAt`). A different stored state is refused, never overwritten.
 *  - Approvals and rejections are final. An escalation may be followed by one approval or rejection.
 *  - The member who produced the record may not approve it. A record whose owner is unknown cannot be approved.
 *  - A research projection that a later synthesis has superseded cannot be decided.
 *  - A projection whose version time cannot be read cannot be decided (nothing to bind the decision to).
 *
 * A stored decision counts as bound to its record only when its `integrity` block matches the record it is stored
 * on. Decisions written before this module existed carry no such block and are never presented as verified.
 */
import { strictTimestampMillis } from "@/lib/governance/legacyReviewBinding";

/**
 * The canonical artifact a projection names. Same rule as `teamRunRowLinkage` in legacyReviewReadDomain.ts (kept
 * local so this module stays free of server-only imports): exactly one of `runId` / `verificationId`.
 */
function linkageOf(raw: Record<string, unknown>): { kind: "run" | "verification"; id: string } | { kind: "none" | "conflict" } {
  const runId = nonEmptyString(raw.runId);
  const verificationId = nonEmptyString(raw.verificationId);
  if (runId !== null && verificationId !== null) return { kind: "conflict" };
  if (runId !== null) return { kind: "run", id: runId };
  if (verificationId !== null) return { kind: "verification", id: verificationId };
  return { kind: "none" };
}

export const TEAM_RUN_DECISION_INTEGRITY_VERSION = 1 as const;

export type TeamRunDecisionAction = "approved" | "rejected" | "escalated";

const ACTIONS: readonly TeamRunDecisionAction[] = ["approved", "rejected", "escalated"];
const NOTES_MAX = 4000;

export type TeamRunDecisionRefusal = { ok: false; status: number; code: string; message: string };

const refuse = (status: number, code: string, message: string): TeamRunDecisionRefusal => ({ ok: false, status, code, message });

export type TeamRunDecisionRequest = {
  action: TeamRunDecisionAction;
  notes: string;
  /** The decision state the caller decided against: `null` (no decision yet) or the current decision's `decidedAt`. */
  expectedDecidedAt: string | null;
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmptyString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

export function parseTeamRunDecisionRequest(body: unknown): { ok: true; request: TeamRunDecisionRequest } | TeamRunDecisionRefusal {
  if (!isPlainObject(body)) return refuse(400, "bad_request", "Invalid JSON.");
  const action = body.action;
  if (!ACTIONS.includes(action as TeamRunDecisionAction)) return refuse(400, "validation_error", "Invalid action.");
  if (!Object.prototype.hasOwnProperty.call(body, "expectedDecidedAt")) {
    return refuse(400, "expected_decision_state_required", "Refresh the record and try again.");
  }
  const expected = body.expectedDecidedAt;
  if (expected !== null && nonEmptyString(expected) === null) {
    return refuse(400, "expected_decision_state_required", "Refresh the record and try again.");
  }
  if (body.notes !== undefined && typeof body.notes !== "string") return refuse(400, "validation_error", "Invalid notes.");
  return {
    ok: true,
    request: {
      action: action as TeamRunDecisionAction,
      notes: typeof body.notes === "string" ? body.notes.slice(0, NOTES_MAX) : "",
      expectedDecidedAt: expected as string | null,
    },
  };
}

export type StoredTeamRunDecision = {
  action: TeamRunDecisionAction;
  decidedBy: string;
  decidedAt: string;
  notes: string;
  integrity: {
    v: typeof TEAM_RUN_DECISION_INTEGRITY_VERSION;
    decisionId: string;
    teamId: string;
    projectionId: string;
    /** The projection's own creation time (ISO): the record version this decision was made on. */
    projectionCreatedAt: string;
    /** The member who produced the record (the projection's `userId`). */
    ownerUid: string | null;
    /** True when the record's owner recorded this decision themselves (a rejection or escalation; never an approval). */
    decidedByRecordOwner: boolean;
    runId: string | null;
    verificationId: string | null;
    /** For a research projection: the run's `synthesizedAt` (ISO) read in the deciding transaction, if readable. */
    runSynthesizedAt: string | null;
    /** The decision this one follows (an escalation), or null. */
    previous: { action: TeamRunDecisionAction; decidedBy: string | null; decidedAt: string } | null;
  };
};

export type TeamRunDecisionEvaluation =
  | { ok: true; humanDecision: StoredTeamRunDecision; previousAction: TeamRunDecisionAction | null }
  | TeamRunDecisionRefusal;

/**
 * Decides whether `request` may be recorded on `projection`, and builds the decision to store.
 * `canonicalInLegacyDomain` is the caller's transactional finding that the linked run or verification exists and
 * belongs to legacy Team authority (no Workspace binding).
 */
export function evaluateTeamRunDecision(args: {
  callerUid: string;
  callerTeamId: string;
  projectionId: string;
  projection: Record<string, unknown>;
  request: TeamRunDecisionRequest;
  canonicalInLegacyDomain: boolean;
  /** The linked run as read in the transaction (research projections only), else null. */
  run: Record<string, unknown> | null;
  /** Another projection of the same run, in the same team, was written after this one. */
  newerProjectionExists: boolean;
  decisionId: string;
  nowIso: string;
}): TeamRunDecisionEvaluation {
  const { projection, request } = args;
  if (projection.teamId !== args.callerTeamId) return refuse(403, "forbidden", "Team access required");
  if (projection.adaptive === true) {
    return refuse(409, "adaptive_projection", "This record is decided through adaptive review.");
  }
  const linkage = linkageOf(projection);
  if (linkage.kind !== "run" && linkage.kind !== "verification") {
    return refuse(409, "record_unbound", "This record cannot be reviewed.");
  }
  if (!args.canonicalInLegacyDomain) return refuse(404, "not_found", "Run not found.");

  const projectedMs = strictTimestampMillis(projection.timestamp);
  if (projectedMs === null) return refuse(409, "record_version_unknown", "This record cannot be reviewed.");

  // Current decision state.
  const prior = projection.humanDecision;
  let priorAction: TeamRunDecisionAction | null = null;
  let priorDecidedAt: string | null = null;
  let priorDecidedBy: string | null = null;
  if (prior !== undefined && prior !== null) {
    if (!isPlainObject(prior) || !ACTIONS.includes(prior.action as TeamRunDecisionAction) || nonEmptyString(prior.decidedAt) === null) {
      return refuse(409, "decision_unreadable", "This record's existing decision could not be read.");
    }
    priorAction = prior.action as TeamRunDecisionAction;
    priorDecidedAt = prior.decidedAt as string;
    priorDecidedBy = nonEmptyString(prior.decidedBy);
  }
  if (request.expectedDecidedAt !== priorDecidedAt) {
    return refuse(409, "stale_decision_state", "This record's decision has changed since you last viewed it. Refresh and try again.");
  }
  if (priorAction === "approved" || priorAction === "rejected") {
    return refuse(409, "decision_already_recorded", "This record already has a final decision.");
  }
  if (priorAction === "escalated" && request.action === "escalated") {
    return refuse(409, "decision_already_recorded", "This record is already escalated.");
  }

  // Separation of duties.
  const ownerUid = nonEmptyString(projection.userId);
  if (request.action === "approved") {
    if (ownerUid === null) return refuse(409, "record_owner_unknown", "This record cannot be approved.");
    if (ownerUid === args.callerUid) return refuse(403, "self_approval_forbidden", "You cannot approve your own record.");
  }

  // Version binding.
  let runSynthesizedAt: string | null = null;
  if (linkage.kind === "run") {
    if (args.newerProjectionExists) return refuse(409, "record_superseded", "A newer version of this report exists. Review that version.");
    const synthesizedMs = args.run ? strictTimestampMillis(args.run.synthesizedAt) : null;
    if (synthesizedMs !== null && synthesizedMs > projectedMs) {
      return refuse(409, "record_superseded", "A newer version of this report exists. Review that version.");
    }
    runSynthesizedAt = synthesizedMs === null ? null : new Date(synthesizedMs).toISOString();
  }

  const humanDecision: StoredTeamRunDecision = {
    action: request.action,
    decidedBy: args.callerUid,
    decidedAt: args.nowIso,
    notes: request.notes,
    integrity: {
      v: TEAM_RUN_DECISION_INTEGRITY_VERSION,
      decisionId: args.decisionId,
      teamId: args.callerTeamId,
      projectionId: args.projectionId,
      projectionCreatedAt: new Date(projectedMs).toISOString(),
      ownerUid,
      decidedByRecordOwner: ownerUid !== null && ownerUid === args.callerUid,
      runId: linkage.kind === "run" ? linkage.id : null,
      verificationId: linkage.kind === "verification" ? linkage.id : null,
      runSynthesizedAt,
      previous: priorAction && priorDecidedAt ? { action: priorAction, decidedBy: priorDecidedBy, decidedAt: priorDecidedAt } : null,
    },
  };
  return { ok: true, humanDecision, previousAction: priorAction };
}

export type TeamRunDecisionBinding = { bound: false } | { bound: true; runSynthesizedAtMs: number | null };

/**
 * Whether the decision stored on `projection` is bound to that projection: written through the integrity rules
 * above, for this projection, this team, this linkage and this record version, and (for an approval) by someone
 * other than the record's owner. Anything else — including every decision written before these rules — is unbound.
 */
export function readTeamRunDecisionBinding(projectionId: string, projection: unknown): TeamRunDecisionBinding {
  const unbound = { bound: false } as const;
  if (!isPlainObject(projection)) return unbound;
  const hd = projection.humanDecision;
  if (!isPlainObject(hd) || !isPlainObject(hd.integrity)) return unbound;
  const integrity = hd.integrity;
  if (integrity.v !== TEAM_RUN_DECISION_INTEGRITY_VERSION) return unbound;
  if (nonEmptyString(integrity.decisionId) === null) return unbound;
  if (integrity.projectionId !== projectionId) return unbound;
  if (nonEmptyString(projection.teamId) === null || integrity.teamId !== projection.teamId) return unbound;
  if (!ACTIONS.includes(hd.action as TeamRunDecisionAction)) return unbound;
  const decidedBy = nonEmptyString(hd.decidedBy);
  if (decidedBy === null) return unbound;

  const linkage = linkageOf(projection);
  if (linkage.kind === "run") {
    if (integrity.runId !== linkage.id || integrity.verificationId !== null) return unbound;
  } else if (linkage.kind === "verification") {
    if (integrity.verificationId !== linkage.id || integrity.runId !== null) return unbound;
  } else {
    return unbound;
  }

  const projectedMs = strictTimestampMillis(projection.timestamp);
  const boundMs = strictTimestampMillis(integrity.projectionCreatedAt);
  if (projectedMs === null || boundMs === null || projectedMs !== boundMs) return unbound;

  const ownerUid = nonEmptyString(projection.userId);
  if (integrity.ownerUid !== ownerUid) return unbound;
  if (hd.action === "approved" && (ownerUid === null || ownerUid === decidedBy)) return unbound;
  if (integrity.decidedByRecordOwner !== (ownerUid !== null && ownerUid === decidedBy)) return unbound;

  let runSynthesizedAtMs: number | null = null;
  if (integrity.runSynthesizedAt !== null) {
    runSynthesizedAtMs = strictTimestampMillis(integrity.runSynthesizedAt);
    if (runSynthesizedAtMs === null) return unbound;
  }
  return { bound: true, runSynthesizedAtMs };
}

/**
 * Whether the decision stored on `projection` was recorded by the record's own owner (its `userId`). Read from the
 * stored decider, so it also covers decisions written before the integrity rules. Such a decision is never an
 * independent review.
 */
export function teamRunDecisionMadeByRecordOwner(projection: unknown): boolean {
  if (!isPlainObject(projection) || !isPlainObject(projection.humanDecision)) return false;
  const ownerUid = nonEmptyString(projection.userId);
  return ownerUid !== null && nonEmptyString(projection.humanDecision.decidedBy) === ownerUid;
}
