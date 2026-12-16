/**
 * one presentation rule for every surface that shows a governance status.
 *
 * Invariant: no screen, export or API-derived presentation claims a CURRENT approval unless the server established that
 * the decision covers the current version (`versionState === "verified"`). A missing, unknown or malformed version state
 * — loading, a failed or unauthorised read, an older payload, a field this viewer is not served — is treated exactly like
 * `unverified`: never as an approval. Blocks are always shown as blocks (a block is enforced whatever its version).
 *
 * Pure and client-safe (no I/O, no server imports). The server-side classification is `legacyDecisionVersionState`
 * (lib/governance/legacyReviewBinding.ts) for research runs and `governanceVersionStateFor` for every collection.
 */

export type GovernanceVersionState = "verified" | "superseded" | "unverified";
export type GovernanceStatusValue = "approved" | "needs_review" | "blocked";

export function isGovernanceVersionState(v: unknown): v is GovernanceVersionState {
  return v === "verified" || v === "superseded" || v === "unverified";
}

/** Anything that is not exactly `verified` is not evidence of a current approval. */
export function normalizeGovernanceVersionState(v: unknown): GovernanceVersionState {
  return isGovernanceVersionState(v) ? v : "unverified";
}

export type GovernanceTone = "approved" | "blocked" | "review" | "unverified";

export interface GovernanceStatusPresentation {
  tone: GovernanceTone;
  /** Short label (chips, table cells). */
  label: string;
  /** Full sentence (titles, aria-labels, tooltips). */
  description: string;
  /** True only for an approval established for the current version. */
  isCurrentApproval: boolean;
}

export function governanceStatusPresentation(
  status: GovernanceStatusValue | string | null | undefined,
  versionState: unknown,
  opts: {
    decidedBy?: "human" | "policy" | "unknown";
    /**
     * the status is the browser's copy (local cache, or not yet confirmed by a server read). Such a copy
     * never presents a current approval; a cached block is still shown as a block.
     */
    cached?: boolean;
  } = {}
): GovernanceStatusPresentation | null {
  if (status !== "approved" && status !== "blocked" && status !== "needs_review") return null;
  const v = normalizeGovernanceVersionState(versionState);
  if (status === "blocked") {
    return {
      tone: "blocked",
      label: "Blocked",
      description:
        v === "verified"
          ? "Blocked"
          : v === "superseded"
            ? "Blocked — the block was made on an earlier version and stays in force until this version is decided"
            : "Blocked — the report version this block was made on is not verified; the block stays in force",
      isCurrentApproval: false,
    };
  }
  if (status === "needs_review") {
    return { tone: "review", label: "Review", description: "Review", isCurrentApproval: false };
  }
  if (v === "verified" && opts.cached) {
    return {
      tone: "unverified",
      label: "Approved (cached)",
      description: "Approved when last saved in this browser — current status not confirmed by the server",
      isCurrentApproval: false,
    };
  }
  if (v === "verified") return { tone: "approved", label: "Approved", description: "Approved", isCurrentApproval: true };
  if (v === "superseded") {
    return {
      tone: "unverified",
      label: "Earlier version approved",
      description: "Not approved for this version — the approval was made on an earlier version of this report",
      isCurrentApproval: false,
    };
  }
  return {
    tone: "unverified",
    label: "Approval not verified",
    description:
      opts.decidedBy === "human"
        ? "Human approval not tied to a verified report version"
        : "Approval version not verified — not confirmed for this report version",
    isCurrentApproval: false,
  };
}

/** the queue/CSV wording of a legacy TEAM review decision (lib/governance/teamReviewDecisionVersion.ts). */
export function teamReviewDecisionLabel(action: string, state: unknown): string {
  const word = action.charAt(0).toUpperCase() + action.slice(1);
  if (action !== "approved") return word;
  if (state === "verified") return "Approved";
  if (state === "superseded") return "Approved for an earlier version — not approved for the current report";
  return "Approved snapshot — not verified for the current report version";
}
