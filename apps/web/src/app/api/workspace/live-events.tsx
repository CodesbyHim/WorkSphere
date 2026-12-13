"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { apiRequest } from "@/lib/auth-client";

type Invalidation = { version: 1; type: "tasks.changed" | "comments.changed" | "milestones.changed" | "notifications.changed" | "access.changed" | "teams.changed"; organizationId: string; projectId?: string; taskId?: string; recipientId?: string };
type Hint = Invalidation | { type: "reconcile"; organizationId: string };
type Listener = (hint: Hint) => void;
const LiveContext = createContext<{ subscribe: (listener: Listener) => () => void } | null>(null);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseInvalidation(value: unknown, organizationId: string): Invalidation | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (row.version !== 1 || row.organizationId !== organizationId || !uuid.test(organizationId)) return null;
  if ((row.type === "access.changed" || row.type === "teams.changed") && Object.keys(row).sort().join() === "organizationId,type,version") return row as Invalidation;
  if (row.type === "milestones.changed" && typeof row.projectId === "string" && uuid.test(row.projectId) &&
      Object.keys(row).sort().join() === "organizationId,projectId,type,version") return row as Invalidation;
  if ((row.type === "tasks.changed" || row.type === "comments.changed") && typeof row.projectId === "string" && uuid.test(row.projectId) &&
      typeof row.taskId === "string" && uuid.test(row.taskId) && Object.keys(row).sort().join() === "organizationId,projectId,taskId,type,version") return row as Invalidation;
  if (row.type === "notifications.changed" && typeof row.projectId === "string" && uuid.test(row.projectId) &&
      typeof row.taskId === "string" && uuid.test(row.taskId) && typeof row.recipientId === "string" && uuid.test(row.recipientId) &&
      Object.keys(row).sort().join() === "organizationId,projectId,recipientId,taskId,type,version") return row as Invalidation;
  return null;
}

export function LiveEvents({ organizationId, membershipId, onAccess, children }: {
  organizationId: string; membershipId: string; onAccess: () => void; children: ReactNode;
}) {
  const [listeners] = useState(() => new Set<Listener>());
  const [bus] = useState(() => ({ subscribe(listener: Listener) { listeners.add(listener); return () => { listeners.delete(listener); }; } }));
  useEffect(() => {
    if (!organizationId) return;
    let stopped = false, stream: EventSource | null = null, retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let reconnectAt = 0;
    const lifetime = new AbortController();
    const pending = new Map<string, Hint>();
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    const emit = (hint: Hint) => {
      pending.set(hint.type === "reconcile" ? "reconcile" : `${hint.type}:${hint.projectId ?? ""}:${hint.taskId ?? ""}`, hint);
      if (flushTimer) return;
      flushTimer = setTimeout(() => { flushTimer = undefined; for (const value of pending.values()) {
        for (const listener of listeners) listener(value);
      } pending.clear(); }, 100);
    };
    const reconcile = () => { if (!stopped && document.visibilityState !== "hidden") emit({ type: "reconcile", organizationId }); };
    const connect = () => {
      clearTimeout(retry);
      if (stopped || stream || typeof EventSource === "undefined" || document.visibilityState === "hidden" || !navigator.onLine) return;
      const remaining = reconnectAt - Date.now();
      if (remaining > 0) { retry = setTimeout(connect, remaining); return; }
      const current = new EventSource(`/api/v1/organizations/${organizationId}/events`);
      stream = current;
      current.onopen = () => { if (stopped || stream !== current) return; attempt = 0; reconcile(); };
      current.addEventListener("invalidate", (event) => {
        if (stopped || stream !== current) return;
        let payload: unknown;
        try { payload = JSON.parse((event as MessageEvent).data); } catch { return; }
        const hint = parseInvalidation(payload, organizationId);
        if (!hint || hint.type === "notifications.changed" && hint.recipientId !== membershipId) return;
        emit(hint);
        if (hint.type === "access.changed") onAccess();
      });
      current.onerror = () => {
        if (stopped || stream !== current) return;
        // Native EventSource hides HTTP status and Retry-After. A terminal failure
        // may be a rejected handshake, so wait at least the longest server limit.
        const terminal = current.readyState === EventSource.CLOSED;
        current.close(); stream = null;
        if (attempt === 0) {
          reconcile();
          void apiRequest("auth/me", "GET", undefined, { signal: lifetime.signal }).catch(() => undefined);
        }
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5));
        reconnectAt = Date.now() + (terminal ? 60_000 : 0) + delay / 2 + Math.random() * delay / 2;
        connect();
      };
    };
    const offline = () => { stream?.close(); stream = null; clearTimeout(retry); };
    const recover = () => { if (document.visibilityState === "hidden") { offline(); return; } reconcile(); connect(); };
    const ended = () => { stopped = true; offline(); lifetime.abort(); pending.clear(); };
    connect();
    const interval = setInterval(reconcile, 60_000);
    document.addEventListener("visibilitychange", recover);
    window.addEventListener("focus", recover);
    window.addEventListener("online", recover);
    window.addEventListener("offline", offline);
    window.addEventListener("worksphere-session-ended", ended);
    return () => { ended(); clearInterval(interval); clearTimeout(flushTimer);
      document.removeEventListener("visibilitychange", recover); window.removeEventListener("online", recover);
      window.removeEventListener("focus", recover);
      window.removeEventListener("offline", offline); window.removeEventListener("worksphere-session-ended", ended); };
  }, [organizationId, membershipId, onAccess, listeners]);
  return <LiveContext.Provider value={bus}>{children}</LiveContext.Provider>;
}

export function useLiveHint(listener: Listener) {
  const bus = useContext(LiveContext);
  useEffect(() => bus?.subscribe(listener), [bus, listener]);
}
