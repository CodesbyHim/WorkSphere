"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiRequest, ApiError } from "@/lib/auth-client";
import { useLiveHint } from "./live-events";
import { Notice } from "./workspace-ui";

type Notification = { id: string; kind: string; createdAt: string; readAt: string | null; dismissedAt: string | null; projectId: string; taskId: string };
type Page = { data: Notification[]; nextCursor: string | null };
const notificationLabels: Record<string, string> = {
  "task.status_changed": "Task status changed",
  "task_comment.created": "New comment added to a task",
  "task.due_today": "Task due today",
  "task.overdue": "Task overdue",
};

export function NotificationInbox({ organizationId }: { organizationId: string }) {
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
  return <div ref={container} className="relative">
    <button ref={trigger} type="button" aria-haspopup="dialog" aria-expanded={open} aria-controls="notification-inbox" onClick={() => setOpen(value => !value)} className="rounded-lg border border-stone-300 px-4 py-2 font-medium focus-visible:outline-2 focus-visible:outline-teal-700">Notifications{count > 0 ? ` (${count} unread)` : ""}</button>
    {open && <section id="notification-inbox" role="dialog" aria-modal="false" aria-labelledby="notification-inbox-title"
      aria-busy={loading} className="absolute right-0 z-20 mt-2 max-h-[70vh] w-[min(90vw,26rem)] overflow-auto rounded-xl border border-stone-200 bg-white p-4 shadow-xl">
      <div className="flex items-center justify-between gap-3"><h2 id="notification-inbox-title" className="text-lg font-semibold">Notifications</h2><button ref={closeButton} type="button" onClick={() => { setOpen(false); trigger.current?.focus(); }} aria-label="Close notifications" className="rounded px-2 py-1 hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-teal-700">Close</button></div>
      {error && <div className="mt-3"><Notice error>{error}</Notice><button type="button" onClick={() => void refresh()} className="mt-2 text-teal-800 underline">Retry notifications</button></div>}
      {loading && <p role="status" className="mt-3">Loading notifications…</p>}
      {!loading && !error && items.length === 0 && <p className="mt-3 text-stone-600">No notifications.</p>}
      <ul className="mt-3 divide-y divide-stone-200">{items.map(item => <li key={item.id} className={`space-y-2 py-3 ${item.readAt ? "text-stone-600" : "font-semibold text-stone-900"}`}>
        <a className="block text-teal-800 underline" href={`/api/workspace/organizations/${organizationId}/projects/${item.projectId}/tasks/${item.taskId}`}>{notificationLabels[item.kind] ?? "Task notification"}</a>
        <time dateTime={item.createdAt} className="block text-xs font-normal">{new Date(item.createdAt).toLocaleString()}</time>
        <div className="flex gap-3 text-sm font-normal">{!item.readAt && <button disabled={busy !== null} type="button" onClick={() => void mutate(item, "read")} className="text-teal-800 underline disabled:opacity-50">Mark read</button>}
          <button disabled={busy !== null} type="button" onClick={() => void mutate(item, "dismiss")} className="text-teal-800 underline disabled:opacity-50">Dismiss</button></div>
      </li>)}</ul>
      {cursor && <button type="button" disabled={loading} onClick={() => void refresh(true)} className="mt-3 text-teal-800 underline">Load more notifications</button>}
    </section>}
  </div>;
}
