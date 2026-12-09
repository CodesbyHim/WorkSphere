"use client";

import { useEffect, useState } from "react";
import { ApiError, apiRequest } from "@/lib/auth-client";
import { Notice } from "./workspace-ui";

export type Activity = {
  id: string; kind: string; occurredAt: string; acceptedVersion: number | null;
  actorKind: string; actor: { displayName: string } | null; delta: Record<string, unknown>;
};
const fields = ["title", "description", "status", "priority", "dueOn", "completedAt", "milestoneId", "assigneeId", "parentId"];
const value = (v: unknown) => v === null ? "None" : typeof v === "string" || typeof v === "number" ? String(v) : "Unavailable";

// The parent keys this component by task scope and accepted version. Activity refresh
// never replaces task editor state, and cleanup rejects late requests after unmount.
export function TaskActivity({ path }: { path: string }) {
  const [entries, setEntries] = useState<Activity[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [request, setRequest] = useState<{ cursor: string | null; attempt: number }>({ cursor: null, attempt: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    apiRequest<{ data: Activity[]; nextCursor: string | null }>(`${path}/activity?limit=20${request.cursor ? `&cursor=${encodeURIComponent(request.cursor)}` : ""}`)
      .then((page) => {
        if (!active) return;
        if (!Array.isArray(page.data)) throw new Error("Invalid activity response");
        setEntries((old) => request.cursor ? [...old, ...page.data.filter((row) => !old.some((entry) => entry.id === row.id))] : page.data);
        setCursor(page.nextCursor);
      }).catch((cause) => {
        if (!active) return;
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) setEntries([]);
        setError(true);
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [path, request]);
  function load(next: string | null) {
    setError(false);
    setLoading(true);
    setRequest({ cursor: next, attempt: request.attempt + 1 });
  }
  return <section aria-labelledby="activity-title" className="space-y-4 rounded-2xl border border-stone-200 bg-white p-6 sm:p-8">
    <h2 id="activity-title" className="text-xl font-semibold">Activity history</h2>
    <ol className="space-y-4">
      {entries.map((entry) => <li key={entry.id} className="space-y-2 border-b border-stone-200 pb-4 break-words">
        <p className="font-medium">{entry.kind}{entry.acceptedVersion !== null && ` · Version ${entry.acceptedVersion}`}</p>
        <p>{entry.actor?.displayName ?? (entry.actorKind === "system" ? "System" : "Unavailable actor")} · <time dateTime={entry.occurredAt}>{new Date(entry.occurredAt).toLocaleString()}</time></p>
        <dl className="space-y-2">
          {fields.filter((field) => Object.hasOwn(entry.delta, field)).map((field) => {
            const change = entry.delta[field];
            const pair = change !== null && typeof change === "object" ? change as Record<string, unknown> : null;
            return <div key={field}><dt className="font-medium">{field}</dt><dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{pair && Object.hasOwn(pair, "old") ? `${value(pair.old)} → ${value(pair.new)}` : value(pair && Object.hasOwn(pair, "new") ? pair.new : change)}</dd></div>;
          })}
        </dl>
      </li>)}
    </ol>
    {loading && <Notice>Loading activity…</Notice>}
    {error && <><Notice error>Could not load activity history.</Notice><button type="button" className="underline" onClick={() => load(request.cursor)}>Retry activity</button></>}
    {!loading && !error && entries.length === 0 && <Notice>No activity yet.</Notice>}
    {!loading && !error && cursor && <button type="button" className="underline" onClick={() => load(cursor)}>Load more activity</button>}
  </section>;
}
