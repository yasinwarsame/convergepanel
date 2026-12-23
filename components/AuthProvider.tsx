"use client";

/**
 * Authentication Provider Component
 *
 * Auth Lifecycle Hardening, Step 6.3/6.6/6.8 — this is now the single owner
 * of the client/server session-synchronization state machine
 * (`lib/client/authSessionStateMachine.ts`), not just a passthrough for
 * Firebase's client auth state. Root cause this exists to fix: previously,
 * `user` became non-null (and the whole app treated the visitor as signed
 * in) the instant Firebase's client SDK resolved a credential — with no
 * awareness of whether the server's `__session` cookie had been
 * established for that SAME identity yet. Since every protected API route
 * resolves identity via the `__session` cookie FIRST and only falls back to
 * a request's Bearer token if no cookie is present (`getRequestUid()`,
 * `lib/teams/teamApiAuth.ts`), a cookie left over from a PREVIOUS session
 * could silently keep authorizing requests as the wrong user for as long as
 * it remained valid — regardless of what the UI displayed.
 *
 * This component now:
 * - Listens to `onIdTokenChanged` (a superset of `onAuthStateChanged`: also
 *   fires on silent token refresh), not `onAuthStateChanged`.
 * - Treats every callback with a DIFFERENT uid than previously tracked
 *   (including the very first callback after mount) as a new identity that
 *   must be synchronized with the server before `syncState` can become
 *   `"authenticated"` — this is what makes a direct account switch (no
 *   explicit logout in between) safe, per Step 6.6's fallback path.
 * - Treats a callback with the SAME uid as a routine token refresh, which
 *   keeps `syncState` at `"authenticated"` throughout (no UI flicker) but
 *   still re-syncs the cookie's expiry.
 * - Guards every async result with an operation-generation counter
 *   (`lib/client/authGeneration.ts`) so a stale response — an old login
 *   after a newer one, a refresh after logout, a rapid A→B→A — can never
 *   overwrite state a later operation has already established.
 * - On ANY sync failure or uid mismatch, defensively signs the Firebase
 *   client out too (the server session was already cleared by
 *   `establishServerSession` itself) — the previous identity is never
 *   retained in either place.
 *
 * `user`/`loading`/`authReady`/`isAdmin`/`adminResolved` are kept for
 * backward compatibility with existing consumers that only need to know
 * "is someone signed in" for display purposes (nav links, etc). Any
 * consumer gating a PROTECTED MUTATION must check the new `syncState`
 * (`=== "authenticated"`, or the `canPerformProtectedMutation` helper) —
 * `user` alone is no longer sufficient proof the server agrees.
 *
 * Usage:
 *   const { user, loading, authReady, isAdmin, syncState } = useAuth();
 */

import { createContext, useContext, useEffect, useRef, useReducer, useState, ReactNode } from "react";
import { User, onIdTokenChanged, getIdTokenResult, signOut } from "firebase/auth";
import { auth } from "@/lib/firebase/client";
import { perf } from "@/lib/utils/performance";
import { nextSessionSyncState, canPerformProtectedMutation, type SessionSyncState } from "@/lib/client/authSessionStateMachine";
import { createGenerationGuard } from "@/lib/client/authGeneration";
import { establishServerSession, clearServerSession, clearSessionCookie, cancelPendingSessionSync, SESSION_CLEAR_TIMEOUT_MS } from "@/lib/client/sessionSync";
import { claimSessionIdentity, hasSessionIdentityMarker, isClaimedByAnotherIdentity, isNoLongerCurrentIdentity, markSessionSignedOut } from "@/lib/client/sessionIdentityMarker";
import { logAuthSessionClientEvent } from "@/lib/client/authSessionTelemetry";
import { clearLocalPrivateDataOnSignOut, clearOtherAccountsLocalData } from "@/lib/client/localPrivateData";
import posthog from "posthog-js";

interface AuthContextType {
  user: User | null;
  loading: boolean;
  authReady: boolean;
  isAdmin: boolean;
  adminResolved: boolean;
  /** Step 6.3 state machine — `"authenticated"` is the ONLY state in which client uid and server session uid are confirmed to match. */
  syncState: SessionSyncState;
  /** `syncState === "authenticated"` — convenience for gating protected mutations. */
  canMutate: boolean;
  /**
   * Step 6.7 — call at the very start of an explicit logout, BEFORE the
   * async `clearServerSession()`/`signOut()` calls, so protected mutation
   * UI (gated on `canMutate`) disables immediately rather than only after
   * those calls resolve. The reactive `onIdTokenChanged(null)` callback
   * that follows `signOut()` still drives the actual transition to
   * `signed_out` — this just closes the gap before that fires.
   */
  beginLogout: () => void;
  /**
   * R5 (PR #329 R4 review MINOR-1): true while `authReady` comes ONLY from the
   * 3 s cold-load timeout — the shell is unblocked as signed out, but Firebase
   * has not reported an identity yet (a persisted account may still resolve).
   * Identity-scoped UI (IdentityScopedRoute) treats this as "identity unknown",
   * never as an anonymous identity. Becomes false at the first Firebase callback.
   */
  identityProvisional: boolean;
}

const noop = () => {};

const AuthContext = createContext<AuthContextType>({
  user: null,
  loading: true,
  authReady: false,
  isAdmin: false,
  adminResolved: false,
  syncState: "signed_out",
  canMutate: false,
  beginLogout: noop,
  identityProvisional: false,
});

/**
 * Hook to access authentication context.
 * IMPORTANT: for protected mutations, gate on `canMutate`/`syncState`, not just `user`.
 */
export function useAuth() {
  return useContext(AuthContext);
}

/** Pages rendered on the server from the session cookie alone. */
function isWorkspacePage(): boolean {
  return typeof window !== "undefined" && /^\/workspace(\/|$)/.test(window.location?.pathname ?? "");
}

interface AuthProviderProps {
  children: ReactNode;
}

export function AuthProvider({ children }: AuthProviderProps) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [authReady, setAuthReady] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [adminResolved, setAdminResolved] = useState(false);
  const [identityProvisional, setIdentityProvisional] = useState(false);
  const [syncState, dispatchSync] = useReducer(nextSessionSyncState, "signed_out");

  useEffect(() => {
    perf.mark('auth_check_start');

    let isMounted = true;
    let resolved = false;
    let authReadySet = false;
    const generationGuard = createGenerationGuard();
    const prevUidRef = { current: null as string | null };
    // Round 2 (review B1): the last identity Firebase reported in this tab,
    // INCLUDING one whose server-session sync then failed (prevUidRef is reset
    // before the fail-closed signOut). "Was someone signed in?" for the
    // sign-out cleanup must not depend on whether their sync succeeded.
    const lastIdentityRef = { current: null as string | null };

    // Re-sync chain (reproduced in a real browser): a sync's forced
    // `getIdToken(true)` makes Firebase fire onIdTokenChanged in this tab and,
    // through shared persistence, in every other tab. When each callback starts
    // another forced sync, that never ends once a refresh takes about a second.
    // - Same tab: a callback for the SAME User object while its sync is still
    //   current belongs to that sync and starts nothing. If it brought a newer
    //   token than the one posted, one unforced follow-up sync runs with it,
    //   whether this sync succeeded or failed.
    // - A sync that gets no answer in time also gets one follow-up. A follow-up
    //   that fails gets none, so a failure costs at most one extra sync.
    // - A follow-up that times out hands a token it absorbed to a new sync.
    // - Other tabs: only the first sync of a User object forces a new token.
    // Object identity, not uid: a new sign-in of the same account is a new
    // object and must supersede the old sync.
    const syncInFlight = { user: null as User | null, generation: 0, coalesced: false };
    const forcedForRef = { current: null as User | null };

    // The cookie may belong to an account that is no longer the user here:
    // after an account change, an unconfirmed sign-out clear, or a failed sync
    // of a new identity. Cookie-only pages would act on it, so every sync clears
    // it BEFORE its token read and POST. An ordinary load or refresh never sets this.
    let cookieSuspect = false;
    // One clean-up DELETE at a time: a late second one could remove a newer sync's cookie.
    let pendingClear: Promise<boolean> | null = null;
    const clearSuspectCookie = (): Promise<boolean> => {
      pendingClear ??= clearSessionCookie(SESSION_CLEAR_TIMEOUT_MS).then((cleared) => {
        pendingClear = null;
        if (cleared) cookieSuspect = false;
        return cleared;
      });
      return pendingClear;
    };

    // P-1: a session from before the marker existed, or whose marker the browser
    // dropped, gets a "not found" workspace page until this sync has written the
    // marker. Reload that page once. If the marker cannot be stored, never.
    // Nor after the user has moved on: the next page rendered normally and may hold typed text.
    let addressWithoutIdentity = !hasSessionIdentityMarker() && isWorkspacePage() ? window.location.href : null;
    const reloadIfPageHadNoIdentity = () => {
      if (addressWithoutIdentity !== null && hasSessionIdentityMarker() && window.location.href === addressWithoutIdentity) window.location.reload();
      addressWithoutIdentity = null;
    };

    const timeoutId = setTimeout(() => {
      if (!resolved && isMounted) {
        console.warn("[AuthProvider] Auth check timeout (3s) - unblocking shell, assuming no user");
        // R5: an unblocked shell, not an identity — Firebase has not answered yet. Set FIRST: without batching (legacy
        // roots, tests) every setter renders on its own, and no render may see authReady without this flag.
        setIdentityProvisional(true);
        setUser(null);
        setLoading(false);
        setIsAdmin(false);
        setAdminResolved(true);
        if (!authReadySet) {
          setAuthReady(true);
          authReadySet = true;
        }
        resolved = true;
        perf.mark('auth_check_timeout');
        perf.measure('auth_check_timeout_duration', 'auth_check_start', 'auth_check_timeout');
        perf.logMetrics();
      }
    }, 3000);

    const syncWithServer = async (nextUser: User, isNewIdentity: boolean, myGeneration: number, isFollowUp = false, isContinuation = isFollowUp): Promise<void> => {
      syncInFlight.user = nextUser;
      syncInFlight.generation = myGeneration;
      syncInFlight.coalesced = false;
      // P-1: a sync this tab starts by itself, not on word from Firebase, may be
      // running before Firebase has told it that the account changed elsewhere.
      const stopIfNoLongerCurrent = (): boolean => {
        if (!isNoLongerCurrentIdentity(nextUser.uid)) return false;
        syncInFlight.user = null;
        logAuthSessionClientEvent("stale_auth_operation_discarded", { operationGeneration: myGeneration });
        return true;
      };
      if (isContinuation && stopIfNoLongerCurrent()) return;
      if (cookieSuspect) {
        // First, so that the server refuses the suspect cookie even if the clear gets no answer.
        if (isNewIdentity) claimSessionIdentity(nextUser.uid);
        // Non-mutating meanwhile (syncing_session). If the clear fails, go on: only
        // a POST that replaces the cookie can authenticate, a timeout clears again
        // or signs out, and any other failure signs out.
        await clearSuspectCookie();
        if (!isMounted || !generationGuard.isCurrent(myGeneration)) return;
        // The marker named this account before the clear. If it no longer does, another tab has signed in or out since.
        if (stopIfNoLongerCurrent()) return;
      }
      const forceRefresh = forcedForRef.current !== nextUser;
      forcedForRef.current = nextUser;
      let postedToken: string | null = null;
      const syncUser = {
        uid: nextUser.uid,
        getIdToken: async (force?: boolean): Promise<string> => (postedToken = await nextUser.getIdToken(force)),
      };
      const absorbedNewerToken = async (): Promise<boolean> => {
        if (!syncInFlight.coalesced) return false;
        const currentToken = await nextUser.getIdToken().catch(() => postedToken);
        return currentToken !== postedToken;
      };
      let followUp = false;
      const outcome = await establishServerSession(syncUser, {
        generation: myGeneration,
        newIdentity: isNewIdentity,
        forceRefresh,
        beforeFailClosed: async (reason) => {
          if (!isMounted || !generationGuard.isCurrent(myGeneration)) return false;
          followUp = !isFollowUp && reason !== "uid_mismatch" && (await absorbedNewerToken());
          // Nothing newer to sync: stop absorbing now, so a slow cookie clear cannot hold later callbacks.
          if (!followUp && generationGuard.isCurrent(myGeneration)) syncInFlight.user = null;
          return followUp;
        },
      });

      const superseded = !outcome.ok && outcome.reason === "superseded";
      if (superseded && syncInFlight.generation === myGeneration) syncInFlight.user = null; // stop absorbing callbacks
      if (!isMounted || !generationGuard.isCurrent(myGeneration) || superseded) {
        // A newer callback (another refresh, a switch, a logout) has already
        // started since this one began — its own processing owns state now.
        logAuthSessionClientEvent("stale_auth_operation_discarded", { operationGeneration: myGeneration });
        return;
      }
      // Still current, so the record is this sync's own.
      if (!outcome.ok && !isFollowUp && (outcome.reason === "timeout" || outcome.reason === "network_error")) {
        followUp = outcome.reason === "timeout" || (await absorbedNewerToken());
        if (!isMounted || !generationGuard.isCurrent(myGeneration)) return;
      }
      if (followUp) {
        // No sign-out and no state change yet: the follow-up decides. For an
        // unconfirmed identity it starts by clearing the cookie.
        if (isNewIdentity) cookieSuspect = true;
        await syncWithServer(nextUser, isNewIdentity, generationGuard.next(), true);
        return;
      }
      const coalesced = syncInFlight.coalesced;
      syncInFlight.user = null;

      if (outcome.ok) {
        cookieSuspect = false; // the POST replaced the cookie
        prevUidRef.current = outcome.uid;
        dispatchSync({ type: isNewIdentity ? "session_sync_succeeded" : "token_refresh_succeeded" });
        reloadIfPageHadNoIdentity();

        // Admin claim check — only meaningful once the server agrees this is
        // the current identity. Non-blocking for isMounted races: guarded by
        // the SAME generation check above before this point.
        try {
          const tokenResult = await getIdTokenResult(nextUser);
          if (isMounted && generationGuard.isCurrent(myGeneration)) {
            setIsAdmin(tokenResult.claims.admin === true);
            setAdminResolved(true);
          }
        } catch {
          if (isMounted && generationGuard.isCurrent(myGeneration)) {
            setIsAdmin(false);
            setAdminResolved(true);
          }
        }

        if (coalesced && postedToken !== null) {
          const currentToken = await nextUser.getIdToken().catch(() => postedToken);
          if (isMounted && currentToken !== postedToken && generationGuard.isCurrent(myGeneration)) {
            await syncWithServer(nextUser, false, generationGuard.next(), false, true);
          }
        }
      } else if (outcome.reason === "timeout") {
        // No answer again. Firebase stays signed in, but the tab is non-mutating
        // until a sync succeeds; the next token change starts one.
        prevUidRef.current = null;
        dispatchSync({ type: isNewIdentity ? "session_sync_failed" : "token_refresh_failed" });
        setIsAdmin(false);
        setAdminResolved(true);
        // A confirmed identity's refresh keeps its cookie: it is this user's own.
        if (isNewIdentity) {
          // Absorb callbacks while clearing, so no new cookie is set and then removed.
          syncInFlight.user = nextUser;
          cookieSuspect = true;
          const cleared = await clearSuspectCookie();
          if (!isMounted || !generationGuard.isCurrent(myGeneration)) return;
          syncInFlight.user = null;
          if (!cleared) {
            // Another account's cookie may still be there, so this user must not stay shown.
            try {
              await signOut(auth);
            } catch {
              // Already session_error, as below.
            }
            return;
          }
        }
        // A token absorbed since the last POST would otherwise be lost until the
        // next one. Only a token from outside this sync differs from the posted
        // one, so this runs at most once per delivered token and cannot loop.
        if (await absorbedNewerToken()) {
          if (!isMounted || !generationGuard.isCurrent(myGeneration)) return;
          const nextGeneration = generationGuard.next();
          dispatchSync({ type: "client_signed_in", uid: nextUser.uid });
          dispatchSync({ type: "session_sync_started" });
          await syncWithServer(nextUser, true, nextGeneration, false, true);
        }
      } else {
        // Fail closed: `establishServerSession` already cleared the server
        // cookie. The previous identity must never be retained on the
        // client either, so sign Firebase out too — this itself fires
        // another onIdTokenChanged(null) callback that completes the
        // transition to `signed_out`.
        prevUidRef.current = null;
        dispatchSync({ type: isNewIdentity ? "session_sync_failed" : "token_refresh_failed" });
        setIsAdmin(false);
        setAdminResolved(true);
        try {
          await signOut(auth);
        } catch {
          // If sign-out itself fails, the state machine is already in
          // session_error (never authenticated), which is the fail-closed
          // outcome this branch exists to guarantee.
        }
      }
    };

    const unsubscribe = onIdTokenChanged(auth, async (nextUser) => {
      if (!isMounted) return;

      if (nextUser && nextUser === syncInFlight.user && generationGuard.isCurrent(syncInFlight.generation)) {
        syncInFlight.coalesced = true;
        logAuthSessionClientEvent("sync_callback_coalesced", { operationGeneration: syncInFlight.generation });
        return;
      }

      const myGeneration = generationGuard.next();

      if (!authReadySet) {
        setAuthReady(true);
        authReadySet = true;
      }
      if (!resolved) {
        clearTimeout(timeoutId);
        resolved = true;
        perf.mark('auth_check_resolved');
        perf.measure('auth_check_duration', 'auth_check_start', 'auth_check_resolved');
      }

      // ── Signed out (explicit logout, revoked session, or the SDK could not refresh) ──
      if (!nextUser) {
        // Privacy remediation (2026-11-17 audit): this branch is reached by
        // EVERY sign-out path (TopNav, profile, revoked/expired session,
        // fail-closed sync failure), so it is the one place that removes
        // browser-side copies of user content — the per-uid history cache
        // (claims + model output) and, for a real sign-out, the /verify
        // pending input — and, when
        // an identity was actually signed in, unlinks the PostHog distinct
        // id so later anonymous events are not attributed to that person.
        // Synchronous and first, before any await, so nothing can re-read
        // the cache in between.
        const signedOutUid = lastIdentityRef.current;
        const hadIdentity = prevUidRef.current !== null || lastIdentityRef.current !== null;
        lastIdentityRef.current = null;
        forcedForRef.current = null;
        // Round 2 (review B1): the /verify pending input is cleared only when
        // a signed-in identity signs out — an anonymous cold load also lands
        // here and must keep it (lib/client/verifyPrefill.ts).
        clearLocalPrivateDataOnSignOut({ hadIdentity });
        if (hadIdentity) {
          try {
            posthog.reset();
          } catch {
            /* analytics never blocks sign-out */
          }
        }
        prevUidRef.current = null;
        dispatchSync({ type: "client_signed_out" });
        setUser(null);
        setIdentityProvisional(false); // R5: Firebase answered — after setUser, so no render pairs the old user with it

        setLoading(false);
        setIsAdmin(false);
        setAdminResolved(true);
        // Defensive cleanup: whatever caused Firebase to report no user, make
        // sure the server cookie doesn't outlive it. Safe to call even if
        // logout already cleared it (idempotent). Guarded so a login that
        // starts WHILE this is in flight can't have its own sync clobbered.
        cookieSuspect = true;
        // P-1: when another tab has meanwhile signed in as someone else, the
        // session is that account's, and clearing it would sign them out.
        if (signedOutUid !== null && isClaimedByAnotherIdentity(signedOutUid)) {
          cancelPendingSessionSync();
        } else if (signedOutUid === null) {
          // Nobody was signed in here, so this is no sign-out: recording one would stop a tab that has
          // just signed in from renewing its session. Only a cookie that may still be there needs it.
          if (await clearSessionCookie()) cookieSuspect = false;
          else if (generationGuard.isCurrent(myGeneration)) markSessionSignedOut();
        } else if (await clearServerSession()) {
          cookieSuspect = false;
        }
        if (!generationGuard.isCurrent(myGeneration)) {
          logAuthSessionClientEvent("stale_auth_operation_discarded", { operationGeneration: myGeneration });
        }
        return;
      }

      // ── Signed in: distinguish a new identity from a same-uid token refresh ──
      if (lastIdentityRef.current !== null && lastIdentityRef.current !== nextUser.uid) {
        // Account change: nothing about the cookie is confirmed any more, not even
        // for a return to the account confirmed before (A, then B, then A).
        prevUidRef.current = null;
        cookieSuspect = true;
      }
      const isNewIdentity = prevUidRef.current === null || prevUidRef.current !== nextUser.uid;
      setUser(nextUser);
      setIdentityProvisional(false); // R5: Firebase answered — after setUser (see the null branch)
      setLoading(false);

      if (isNewIdentity) {
        // Privacy remediation (2026-11-17): a direct account switch (no
        // logout in between) must not leave the previous account's cached
        // history on this browser.
        clearOtherAccountsLocalData(nextUser.uid);
        lastIdentityRef.current = nextUser.uid;
        dispatchSync({ type: "client_signed_in", uid: nextUser.uid });
        dispatchSync({ type: "session_sync_started" });
      } else {
        dispatchSync({ type: "token_refresh_started" });
      }

      await syncWithServer(nextUser, isNewIdentity, myGeneration);
    });

    return () => {
      isMounted = false;
      clearTimeout(timeoutId);
      unsubscribe();
    };
  }, []);

  const beginLogout = () => dispatchSync({ type: "logout_started" });

  return (
    <AuthContext.Provider
      value={{ user, loading, authReady, isAdmin, adminResolved, syncState, canMutate: canPerformProtectedMutation(syncState), beginLogout, identityProvisional }}
    >
      {children}
    </AuthContext.Provider>
  );
}
