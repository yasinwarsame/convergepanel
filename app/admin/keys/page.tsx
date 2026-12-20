"use client";

/**
 * Admin provider-key status (G-15): read-only. Shows whether each panel provider has an API key present in the
 * deployment environment. Keys are not entered, stored or displayed here; they are managed in the deployment
 * environment. "Present" is not proof that a key is valid.
 */

import { useEffect, useState } from "react";
import { useAuth } from "@/components/AuthProvider";

type Presence = Record<string, { configured: boolean }>;

const PROVIDERS: { id: string; label: string }[] = [
  { id: "chatgpt", label: "OpenAI (ChatGPT)" },
  { id: "claude", label: "Anthropic (Claude)" },
  { id: "grok", label: "xAI (Grok)" },
  { id: "perplexity", label: "Perplexity" },
  { id: "gemini", label: "Google (Gemini)" },
];

export default function AdminKeysPage() {
  const { user, loading: authLoading, authReady, isAdmin } = useAuth();
  const [status, setStatus] = useState<Presence | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    if (authLoading) return;
    if (!isAdmin || !user) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const { authedFetch } = await import("@/lib/client/authedFetch");
        const res = await authedFetch("/api/admin/keys", { user, authReady, method: "GET", cache: "no-store" });
        if (res.status === 401) throw new Error("Your session may have expired. Please refresh the page or sign in again.");
        if (res.status === 403) throw new Error("This page requires the system administrator role.");
        if (!res.ok) throw new Error("Could not load provider key status.");
        const data = await res.json();
        if (!cancelled) setStatus(data?.status ?? null);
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
      <div className="flex min-h-[60vh] flex-col items-center justify-center gap-2 text-gray-600">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-sky-400 border-t-transparent" />
        <p className="text-sm tracking-wide">Loading ConvergePanel…</p>
      </div>
    );
  }

  return (
    <div>
      <h1 className="text-3xl font-bold text-gray-900 mb-2">Provider API keys</h1>
      <p className="text-sm text-gray-600 mb-6">
        Shows whether a key is present in the deployment environment. Present does not mean the key is valid. Keys are
        managed in the deployment environment, not on this page.
      </p>

      {error && (
        <div className="mb-4 bg-red-50 border border-red-200 rounded-lg p-4">
          <p className="text-sm text-red-800">{error}</p>
        </div>
      )}

      {status && (
        <div className="bg-white rounded-lg shadow divide-y divide-gray-100">
          {PROVIDERS.map((p) => {
            const configured = status[p.id]?.configured === true;
            return (
              <div key={p.id} className="flex items-center justify-between p-4">
                <span className="text-sm font-medium text-gray-900">{p.label}</span>
                <span className={configured ? "text-sm text-green-700" : "text-sm text-gray-500"}>
                  {configured ? "Key present" : "No key"}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
