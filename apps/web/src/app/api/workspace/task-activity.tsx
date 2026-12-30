"use client";

import { localTimestamp } from "./work-dates";

import { useEffect, useState } from "react";
import { ApiError, apiRequest } from "@/lib/auth-client";
import { Notice } from "./workspace-notice";
import { WorkspaceIcon, workLabel } from "./workspace-primitives";

export type Activity = {
  id: string; kind: string; occurredAt: string; acceptedVersion: number | null;
  actorKind: string; actor: { displayName: string } | null; delta: Record<string, unknown>;
};
const fields = {
  title: "Title", description: "Description", status: "Status", priority: "Priority", dueOn: "Due date",
  completedAt: "Completed at", milestoneId: "Milestone", assigneeId: "Assignee", parentId: "Parent task",
};
const events: Record<string, string> = {
  "task.created": "Task created", "task.updated": "Task updated",
  "task.assignment_revoked": "Task assignment removed",
};
const value = (v: unknown, field: string) => {
  if (v === null) return "None";
  if (typeof v === "string") return field === "status" || field === "priority" ? workLabel(v) : v;
  return typeof v === "number" ? String(v) : "Unavailable";
};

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
  return <section aria-labelledby="activity-title" className="workspace-surface space-y-4">
    <h2 id="activity-title" className="workspace-section-title">Activity history</h2>
    <ol className="workspace-timeline">
      {entries.map((entry) => <li key={entry.id}>
        <span className="workspace-timeline-marker"><WorkspaceIcon name={entry.kind === "task.created" ? "plus" : "history"} size={15} /></span>
        <p className="font-semibold">{events[entry.kind] ?? "Task activity"}{entry.acceptedVersion !== null && ` · Version ${entry.acceptedVersion}`}</p>
        <p className="text-sm text-stone-600">{entry.actor?.displayName ?? (entry.actorKind === "system" ? "System" : "Unavailable actor")} · <time dateTime={entry.occurredAt}>{localTimestamp(entry.occurredAt)}</time></p>
        <dl className="workspace-activity-changes">
          {Object.entries(fields).filter(([field]) => Object.hasOwn(entry.delta, field)).map(([field, label]) => {
            const change = entry.delta[field];
            const pair = change !== null && typeof change === "object" ? change as Record<string, unknown> : null;
            return <div key={field}><dt>{label}</dt><dd>{pair && Object.hasOwn(pair, "old") ? `${value(pair.old, field)} → ${value(pair.new, field)}` : value(pair && Object.hasOwn(pair, "new") ? pair.new : change, field)}</dd></div>;
          })}
        </dl>
      </li>)}
    </ol>
    {loading && <Notice>Loading activity…</Notice>}
    {error && <><Notice error>Could not load activity history.</Notice><button type="button" className="workspace-header-button" onClick={() => load(request.cursor)}>Retry activity</button></>}
    {!loading && !error && entries.length === 0 && <Notice>No activity yet.</Notice>}
    {!loading && !error && cursor && <button type="button" className="workspace-header-button" onClick={() => load(cursor)}>Load more activity</button>}
  </section>;
}
