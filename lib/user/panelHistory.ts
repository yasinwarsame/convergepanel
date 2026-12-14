/**
 * User-facing server utilities: history payloads and cross-feature mappers.
 */

import type { GovernanceVersionState } from "@/lib/governance/approvalPresentation";
import type { ModelId } from "@/lib/types";
import type { ConsensusScoreWithheldReason, StoredConsensusIndependence } from "@/lib/panel/independentVoices";
import type { QueryType } from "@/lib/adaptiveSchema/types";
import type { ClaimScoreBasis } from "@/lib/verification/claimStatementBasisSources";

/** Stored on run / verification docs when org governance evaluation ran. */
export type PanelHistoryGovernanceStatus = "approved" | "needs_review" | "blocked";

export type PanelHistoryResearchItem = {
  type: "research";
  id: string;
  at: string;
  question: string;
  selectedModels: ModelId[];
  status?: string;
  modelsOk?: number;
  modelsTotal?: number;
  /**
   * From stored synthesis consensus summary when available (0–100) AND the run's persisted rows prove at least two
   * independent executing models; otherwise absent and `synthesisConsensusWithheld` says why.
   */
  synthesisConsensusScore?: number;
  synthesisConsensusWithheld?: ConsensusScoreWithheldReason;
  governanceStatus?: PanelHistoryGovernanceStatus;
  /** server version state of governanceStatus; absent = unverified (never shown as an approval). */
  governanceVersionState?: GovernanceVersionState;
  /**
   * Query-Routing Redesign, Phase 1 — summary-only signal that a versioned
   * adaptive envelope exists on this run, so the history list can badge it
   * without fetching the full envelope (that's the detail endpoint's job —
   * see app/api/user/runs/[runId]/route.ts). Absent for runs from before
   * this phase and for the 10 legacy-active schemas, which never build one.
   */
  hasAdaptiveOutput?: boolean;
  adaptiveSchemaId?: QueryType;
};

export type PanelHistoryVerificationItem = {
  type: "verification";
  id: string;
  at: string;
  claim: string;
  verdict: string;
  /** The stored score, or null when it is withheld (`consensusWithheld`): not a multi-model consensus. */
  consensusScore: number | null;
  /** Present when the stored rows do not prove >= 2 independent executing models (lib/panel/storedVerificationIndependence.ts). */
  consensusWithheld?: ConsensusScoreWithheldReason;
  /** Whether the stored rows prove >= 2 independent executing models with a usable answer. */
  modelIndependence: StoredConsensusIndependence;
  /**
   * R4 owner ruling, additive: "slot_responses" when the presented score's answering slots are not each a distinct
   * identified executing model — the history suffix then qualifies it (lib/verification/claimStatementBasisSources.ts).
   * R6 (owner decision B3): the server sends the explicit basis on EVERY claim item (`storedClaimScoreBasis`), so a
   * client item without it is one cached before the marker existed (shown as a historical, unverified score).
   */
  consensusBasis?: ClaimScoreBasis;
  governanceStatus?: PanelHistoryGovernanceStatus;
  /** server version state of governanceStatus; absent = unverified (never shown as an approval). */
  governanceVersionState?: GovernanceVersionState;
};

export type PanelHistoryVideoVerificationItem = {
  type: "video_verification";
  id: string;
  at: string;
  fileName: string;
  durationSeconds: number;
  verdict: string;
  /**
   * The stored score; ABSENT when it is withheld (`consensusWithheld`; C-c CC-07/CC-08, PQ-2 strict: video rows record
   * no provider, so a stored video score is never presented as a multi-model consensus). Absent rather than null so the
   * frozen History renderer (app/page.tsx, number | undefined) is untouched.
   */
  consensusScore?: number;
  consensusWithheld?: ConsensusScoreWithheldReason;
  governanceStatus?: PanelHistoryGovernanceStatus;
  /** server version state of governanceStatus; absent = unverified (never shown as an approval). */
  governanceVersionState?: GovernanceVersionState;
};

export type PanelHistoryItem =
  | PanelHistoryResearchItem
  | PanelHistoryVerificationItem
  | PanelHistoryVideoVerificationItem;
