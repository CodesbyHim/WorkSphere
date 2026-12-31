"use client";

import { localTimestamp } from "./work-dates";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiRequest, ApiError } from "@/lib/auth-client";
import { useLiveHint } from "./live-events";
import { Notice } from "./workspace-notice";
import { WorkspaceIcon } from "./workspace-primitives";

type Notification = { id: string; kind: string; createdAt: string; readAt: string | null; dismissedAt: string | null; projectId: string; taskId: string };
type Page = { data: Notification[]; nextCursor: string | null };
const notificationLabels: Record<string, string> = {
  "task.status_changed": "Task status changed",
  "task_comment.created": "New comment added to a task",
  "task.due_today": "Task due today",
  "task.overdue": "Task overdue",
};

export function NotificationInbox({ organizationId, projects = [] }: { organizationId: string; projects?: { id: string; title: string }[] }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<Notification[]>([]);
  const [count, setCount] = useState(0);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const generation = useRef(0);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    closeButton.current?.focus();
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    }
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("keydown", dismiss);
    document.addEventListener("pointerdown", dismissOutside);
    return () => {
      document.removeEventListener("keydown", dismiss);
      document.removeEventListener("pointerdown", dismissOutside);
    };
  }, [open]);
  const refresh = useCallback(async (more = false) => {
    const request = ++generation.current;
    setLoading(true); setError("");
    try {
      const [total, page] = await Promise.all([
        apiRequest<{ count: number }>(`organizations/${organizationId}/notifications/unread-count`),
        open ? apiRequest<Page>(`organizations/${organizationId}/notifications?limit=20${more && cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`) : Promise.resolve(null),
      ]);
      if (request !== generation.current) return;
      setCount(total.count);
      if (page) { setItems(old => more ? [...old, ...page.data.filter(item => !old.some(row => row.id === item.id))] : page.data); setCursor(page.nextCursor); }
    } catch (cause) {
      if (request !== generation.current) return;
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
        setItems([]); setCount(0); setCursor(null);
        setError("Notification access is no longer available.");
      } else setError("Could not load notifications. Try again.");
    } finally { if (request === generation.current) setLoading(false); }
  }, [organizationId, open, cursor]);
  useEffect(() => { const timer = setTimeout(() => { void refresh(); }, 0); return () => { clearTimeout(timer); generation.current++; }; }, [organizationId, open]);
  useLiveHint(useCallback(hint => {
    if (hint.organizationId === organizationId && ["reconcile", "notifications.changed", "access.changed"].includes(hint.type)) void refresh();
  }, [organizationId, refresh]));
  async function mutate(item: Notification, action: "read" | "dismiss") {
    if (busy) return;
    setBusy(item.id); setError("");
    try {
      await apiRequest(`organizations/${organizationId}/notifications/${item.id}/${action}`, "POST", {});
      await refresh();
    } catch (cause) {
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) { setItems([]); setCount(0); setCursor(null); }
      setError("Could not update the notification. Try again.");
    } finally { setBusy(null); }
  }
  const projectNames = new Map(projects.map(project => [project.id, project.title]));
  return <div ref={container} className="workspace-inbox">
    <button ref={trigger} type="button" aria-haspopup="dialog" aria-expanded={open} aria-controls="notification-inbox" onClick={() => setOpen(value => !value)}
      aria-label={count > 0 ? `Notifications (${count} unread)` : "Notifications"} className="workspace-icon-button workspace-inbox-trigger">
      <WorkspaceIcon name="bell" size={21} />{count > 0 && <span className="workspace-unread" aria-hidden="true">{count > 99 ? "99+" : count}</span>}
    </button>
    {open && <section id="notification-inbox" role="dialog" aria-modal="false" aria-labelledby="notification-inbox-title"
      aria-busy={loading} className="workspace-inbox-panel">
      <div className="workspace-inbox-heading"><h2 id="notification-inbox-title" className="text-lg font-bold">Notifications</h2><button ref={closeButton} type="button" onClick={() => { setOpen(false); trigger.current?.focus(); }} aria-label="Close notifications" className="workspace-icon-button"><WorkspaceIcon name="close" /></button></div>
      {error && <div className="mt-3"><Notice error>{error}</Notice><button type="button" onClick={() => void refresh()} className="mt-2 text-teal-800 underline">Retry notifications</button></div>}
      {loading && <p role="status" className="mt-3">Loading notifications…</p>}
      {!loading && !error && items.length === 0 && <p className="workspace-empty">No notifications.</p>}
      <ul className="workspace-notification-list">{items.map(item => <li key={item.id} data-unread={!item.readAt}>
        <a className="workspace-text-link" href={`/api/workspace/organizations/${organizationId}/projects/${item.projectId}/tasks/${item.taskId}`}>{notificationLabels[item.kind] ?? "Task notification"}</a>
        {projectNames.has(item.projectId) && <p className="text-sm [overflow-wrap:anywhere]">{projectNames.get(item.projectId)}</p>}
        <time dateTime={item.createdAt} className="block text-xs font-normal">{localTimestamp(item.createdAt)}</time>
        <div className="flex flex-wrap gap-2">{!item.readAt && <button disabled={busy !== null} type="button" onClick={() => void mutate(item, "read")} className="workspace-text-button">Mark read</button>}
          <button disabled={busy !== null} type="button" onClick={() => void mutate(item, "dismiss")} className="workspace-text-button">Dismiss</button></div>
      </li>)}</ul>
      {cursor && <button type="button" disabled={loading} onClick={() => void refresh(true)} className="mt-3 text-teal-800 underline">Load more notifications</button>}
    </section>}
  </div>;
}
