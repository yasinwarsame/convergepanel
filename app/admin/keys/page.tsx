"use client";

/**
 * Admin provider-key status (G-15): read-only. Shows whether each panel provider has an API key present in the
 * deployment environment. Keys are not entered, stored or displayed here; they are managed in the deployment
 * environment. "Present" is not proof that a key is valid.
 */

import { useEffect, useState } from "react";
import { useAuth } from "@/components/AuthProvider";
import {
  PANEL_PROVIDERS,
  PANEL_PROVIDER_LABELS,
  parseProviderKeyStatus,
  type ProviderKeyState,
  type ProviderKeyStatus,
} from "@/lib/admin/providerKeyStatus";

/** "No key" only when the server explicitly reported `configured: false`; no usable entry is "Status unavailable". */
const STATE_TEXT: Record<ProviderKeyState, { text: string; className: string }> = {
  present: { text: "Key present", className: "text-sm text-green-700" },
  absent: { text: "No key", className: "text-sm text-cp-muted" },
  unknown: { text: "Status unavailable", className: "text-sm text-orange-700" },
};

const UNAVAILABLE_MESSAGE =
  "Provider key status is unavailable. The server response was empty or incomplete, so no provider is shown as having or lacking a key.";

export default function AdminKeysPage() {
  const { user, loading: authLoading, authReady, isAdmin } = useAuth();
  const [status, setStatus] = useState<ProviderKeyStatus | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    if (authLoading) return;
    // Never keep an earlier account's result on screen while, or after, this run loads its own.
    setStatus(null);
    setUnavailable(false);
    setError("");
    if (!isAdmin || !user) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        const { authedFetch } = await import("@/lib/client/authedFetch");
        const res = await authedFetch("/api/admin/keys", { user, authReady, method: "GET", cache: "no-store" });
        if (res.status === 401) throw new Error("Your session may have expired. Please refresh the page or sign in again.");
        if (res.status === 403) throw new Error("This page requires the system administrator role.");
        if (!res.ok) throw new Error("Could not load provider key status.");
        const parsed = parseProviderKeyStatus(
          // A 200 whose body is empty or not JSON is an unavailable status, not a parser error to show.
          await res.json().catch(() => null)
        );
        if (!cancelled) {
          setStatus(parsed);
          setUnavailable(parsed === null);
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : "Could not load provider key status.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isAdmin, authLoading, authReady, user]);

  if (loading) {
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center gap-2 text-cp-muted">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-sky-400 border-t-transparent" />
        <p className="text-sm tracking-wide">Loading ConvergePanel…</p>
      </div>
    );
  }

  return (
    <div>
      <h1 className="text-3xl font-bold text-cp-text mb-2">Provider API keys</h1>
      <p className="text-sm text-cp-muted mb-6">
        Shows whether a key is present in the deployment environment. Present does not mean the key is valid. Keys are
        managed in the deployment environment, not on this page.
      </p>

      {error && (
        <div className="mb-4 bg-red-50 border border-red-200 rounded-lg p-4">
          <p className="text-sm text-red-800">{error}</p>
        </div>
      )}

      {!error && unavailable && (
        <div className="mb-4 bg-cp-orange-soft border border-cp-border rounded-lg p-4">
          <p className="text-sm text-cp-text">{UNAVAILABLE_MESSAGE}</p>
        </div>
      )}

      {status && (
        <>
          {status.unknown > 0 && (
            <p className="mb-3 text-sm text-cp-muted">
              Status is unavailable for {status.unknown} of {PANEL_PROVIDERS.length} providers. Unavailable does not
              mean the key is missing.
            </p>
          )}
          <div className="bg-cp-surface border border-cp-border rounded-lg divide-y divide-cp-border-soft">
            {PANEL_PROVIDERS.map((id) => {
              const view = STATE_TEXT[status.states[id]];
              return (
                <div key={id} className="flex items-center justify-between p-4">
                  <span className="text-sm font-medium text-cp-text">{PANEL_PROVIDER_LABELS[id]}</span>
                  <span className={view.className}>{view.text}</span>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
