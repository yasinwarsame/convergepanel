/**
 * the History list merge (moved here from app/page.tsx so it can be tested; behaviour change below).
 *
 * `incoming` is ALWAYS a server history page; `existing` is what the browser holds (the persisted local cache and items
 * added this session). The authoritative server governance state takes precedence over local state.
 *  - Governance status and its version state come from the server row, whatever either copy's timestamp — a later
 *    server block or supersession is never hidden by a cached copy with a newer `at` (the previous research merge
 *    picked the copy with the later `at`, and a locally inserted run's `at` is its completion time, later than the
 *    server's `createdAt`, so the cached status always won).
 *  - Other presentation fields keep their previous merge rules.
 * `withoutVersionStates` drops every version state and marks the status cached (on cache restore and persist, and when a
 * reload starts): a cached or in-memory copy never asserts a verified approval until the server answers again.
 */
type Governance = { governanceStatus?: unknown; governanceVersionState?: unknown; governanceStatusCached?: boolean };
type HistoryLike = Governance & { id: string; type: string; at: string; synthesisConsensusScore?: number; payload?: unknown; modelIndependence?: unknown };

export function sortHistoryDesc<T extends { at: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
}

/** The server row's governance fields, verbatim (absent on the server = absent here); a server row is never "cached". */
function serverGovernance(it: Governance): Governance {
  return { governanceStatus: it.governanceStatus, governanceVersionState: it.governanceStatus ? it.governanceVersionState : undefined, governanceStatusCached: undefined };
}

export function mergeHistoryById<T extends HistoryLike>(existing: T[], incoming: T[], reconcileClaimPayload: (payload: unknown, independence: unknown) => unknown): T[] {
  const map = new Map<string, T>();
  for (const it of existing) map.set(it.id, it);
  for (const it of incoming) {
    const prev = map.get(it.id);
    if (!prev) {
      map.set(it.id, { ...it, ...serverGovernance(it) });
      continue;
    }
    if (it.type === "verification" && prev.type === "verification") {
      // A payload cached before it recorded model independence adopts the independence the server computed for this
      // record from its persisted rows (`it` is a server history row); nothing is inferred (cachedClaimProvenance.ts).
      const payload = reconcileClaimPayload(it.payload ?? prev.payload, it.modelIndependence);
      map.set(it.id, { ...prev, ...it, payload, ...serverGovernance(it) });
    } else if (it.type === "research" && prev.type === "research") {
      const pick = new Date(it.at) >= new Date(prev.at) ? it : prev;
      const other = new Date(it.at) >= new Date(prev.at) ? prev : it;
      map.set(it.id, { ...pick, synthesisConsensusScore: pick.synthesisConsensusScore ?? other.synthesisConsensusScore, ...serverGovernance(it) });
    } else if (it.type === "video_verification" && prev.type === "video_verification") {
      map.set(it.id, { ...prev, ...it, ...serverGovernance(it) });
    } else {
      map.set(it.id, new Date(it.at) >= new Date(prev.at) ? it : prev);
    }
  }
  return sortHistoryDesc(Array.from(map.values()));
}

/**
 * also marks every remaining status as the browser's copy (`governanceStatusCached`), so a cached claim or
 * video approval is shown as "Approved (cached)" — never as a current approval — until a server row replaces it.
 */
export function withoutVersionStates<T extends Governance>(items: T[]): T[] {
  return items.map((i) => {
    const { governanceVersionState: _v, ...rest } = i;
    return (i.governanceStatus ? { ...rest, governanceStatusCached: true } : rest) as T;
  });
}
