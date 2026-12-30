"use client";

import { localTimestamp } from "./work-dates";

import { WorkspaceAvatar } from "./workspace-primitives";

import { zodResolver } from "@hookform/resolvers/zod";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { ApiError, apiRequest } from "@/lib/auth-client";
import { useLiveHint } from "./live-events";
import { workButton, workInput, workPanel } from "./project-task-collections";
import type { OrganizationAccess } from "./workspace-context";
import { isAccessError, reconcileWorkspaceQueries, useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";

type Comment = {
  id: string; body: string | null; version: number; createdAt: string; updatedAt: string;
  editedAt: string | null; deletedAt: string | null;
  author: { memberId: string; displayName: string | null };
};
type Page = { data: Comment[]; nextCursor: string | null };
type Edit = { baseline: Comment; body: string; latest: Comment | null | undefined; error: string };
type FormValue = { body: string };
type Membership = OrganizationAccess["membership"];
const limit = 25;
const normalized = (value: string) => value.replace(/\r\n?/g, "\n").trim();
const count = (value: string) => [...normalized(value)].length;
const valid = (value: string, max: number) => count(value) > 0 && count(value) <= max &&
  !value.includes("\0") && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value);
const bodySchema = z.object({ body: z.string().refine(value => valid(value, 5000), "Enter 1–5,000 characters.") });
const reasonSchema = z.object({ body: z.string().refine(value => valid(value, 500), "Enter 1–500 characters.") });

export function TaskComments({ organizationId, projectId, taskId, membership }: {
  organizationId: string; projectId: string; taskId: string; membership: Membership;
}) {
  const session = useWorkspaceQuerySession();
  const client = useQueryClient();
  const key = useMemo(() => workspaceKeys.comments(session, organizationId, projectId, taskId, limit),
    [session, organizationId, projectId, taskId]);
  const path = `organizations/${organizationId}/projects/${projectId}/tasks/${taskId}/comments`;
  const [edit, setEdit] = useState<Edit | null>(null);
  const [moderating, setModerating] = useState<Comment | null>(null);
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const pending = useRef(false);
  const active = useRef(true);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const editInput = useRef<HTMLTextAreaElement | null>(null);
  const reasonInput = useRef<HTMLTextAreaElement | null>(null);
  const composer = useForm<FormValue>({ resolver: zodResolver(bodySchema), defaultValues: { body: "" } });
  const moderation = useForm<FormValue>({ resolver: zodResolver(reasonSchema), defaultValues: { body: "" } });
  const composerBody = composer.watch("body");
  const reason = moderation.watch("body");
  const reasonField = moderation.register("body");
  const canWrite = membership?.role !== "auditor" && Boolean(membership);
  const query = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    getNextPageParam: (page: Page) => page.nextCursor || undefined,
    queryFn: ({ pageParam, signal }) => apiRequest<Page>(`${path}?${new URLSearchParams({ limit: String(limit), ...(pageParam ? { cursor: pageParam } : {}) })}`, "GET", undefined, { signal }),
    gcTime: 0,
  });
  const denied = isAccessError(query.error);
  const rows = new Map<string, Comment>();
  if (!denied) for (const page of query.data?.pages ?? []) for (const row of page.data) rows.set(row.id, row);
  const comments = [...rows.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

  const reconcile = useCallback(() => reconcileWorkspaceQueries(client, key), [client, key]);
  useLiveHint(useCallback(hint => {
    if (hint.organizationId === organizationId && (hint.type === "reconcile" || hint.type === "access.changed" ||
      hint.type === "comments.changed" && hint.projectId === projectId && hint.taskId === taskId)) void reconcile();
  }, [organizationId, projectId, taskId, reconcile]));

  useEffect(() => {
    active.current = true;
    const ended = () => { active.current = false; setEdit(null); setModerating(null); composer.reset(); moderation.reset(); };
    window.addEventListener("worksphere-session-ended", ended);
    return () => { active.current = false; window.removeEventListener("worksphere-session-ended", ended); };
  }, [composer, moderation]);

  useEffect(() => {
    if (!denied && canWrite) return;
    setEdit(null); setModerating(null); moderation.reset();
    if (denied || !canWrite) composer.reset();
    if (denied) client.removeQueries({ queryKey: key, type: "inactive" });
  }, [denied, canWrite, membership, composer, moderation, client, key]);

  useEffect(() => {
    if (!composer.formState.isDirty && !edit && !moderating) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    const switching = (event: Event) => {
      if (!window.confirm("Leave this page and discard your unsaved comment?")) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    window.addEventListener("worksphere-organization-changing", switching);
    return () => { window.removeEventListener("beforeunload", warn); window.removeEventListener("worksphere-organization-changing", switching); };
  }, [composer.formState.isDirty, edit, moderating]);

  useEffect(() => { if (edit) editInput.current?.focus(); }, [edit?.baseline.id]);
  useEffect(() => { if (moderating) reasonInput.current?.focus(); }, [moderating?.id]);
  const closeDialog = () => { setEdit(null); setModerating(null); moderation.reset(); queueMicrotask(() => returnFocus.current?.focus()); };
  function dismissDialog(event: ReactKeyboardEvent) {
    if (event.key === "Escape" && !busy) {
      event.preventDefault();
      closeDialog();
    }
  }

  async function latest(id: string) {
    await reconcile();
    const pages = client.getQueryData<{ pages: Page[] }>(key)?.pages ?? [];
    return pages.flatMap(page => page.data).find(row => row.id === id) ?? null;
  }

  async function create({ body }: FormValue) {
    if (!canWrite || pending.current || uncertain) return;
    pending.current = true; setBusy(true); setActionError("");
    try {
      await apiRequest(`${path}`, "POST", { body: normalized(body) });
      if (!active.current) return;
      composer.reset();
      await reconcile();
    } catch (cause) {
      if (!active.current) return;
      if (cause instanceof ApiError && cause.status === 0) {
        setUncertain(true); setActionError("The request outcome is uncertain. Refresh the comments before choosing whether to retry.");
        await reconcile();
      } else setActionError(isAccessError(cause) ? "Comment access changed. Refresh the page." : "Could not post the comment. Your draft is preserved.");
    } finally { pending.current = false; if (active.current) setBusy(false); }
  }

  async function saveEdit() {
    if (!edit || pending.current || edit.latest !== undefined || !valid(edit.body, 5000)) return;
    pending.current = true; setBusy(true); setActionError("");
    try {
      await apiRequest(`${path}/${edit.baseline.id}`, "PATCH", { expectedVersion: edit.baseline.version, body: normalized(edit.body) });
      if (!active.current) return;
      closeDialog(); await reconcile();
    } catch (cause) {
      if (!active.current) return;
      if (cause instanceof ApiError && cause.status === 409) {
        try { const current = await latest(edit.baseline.id); setEdit(old => old && { ...old, latest: current, error: !current || current.deletedAt ? "This comment was deleted or is unavailable. Your draft is preserved for review." : "This comment changed. Review the current version before saving again." }); }
        catch { setEdit(old => old && { ...old, error: "Could not load the current comment. Your draft is preserved." }); }
      } else {
        if (cause instanceof ApiError && cause.status === 0) { setUncertain(true); await reconcile(); }
        setEdit(old => old && { ...old, error: "Could not confirm the edit. Your draft is preserved. Review refreshed comments before retrying." });
      }
    } finally { pending.current = false; if (active.current) setBusy(false); }
  }

  async function remove(comment: Comment, moderate = false, reason = "") {
    if (pending.current || uncertain || !canWrite || comment.deletedAt) return;
    if (!moderate && !window.confirm("Delete this comment? It will remain as a deleted placeholder.")) return;
    if (moderate && (!valid(reason, 500) || !window.confirm("Moderate this comment? Its body will be removed."))) return;
    pending.current = true; setBusy(true); setActionError("");
    try {
      await apiRequest(`${path}/${comment.id}${moderate ? "/moderation" : ""}`, moderate ? "POST" : "DELETE",
        { expectedVersion: comment.version, ...(moderate ? { reason: normalized(reason) } : {}) });
      if (!active.current) return;
      closeDialog(); await reconcile();
    } catch (cause) {
      if (!active.current) return;
      if (cause instanceof ApiError && cause.status === 409) {
        await reconcile(); setActionError("This comment changed or was deleted. Review the refreshed timeline before trying again.");
        setModerating(null); moderation.reset();
      } else {
        if (cause instanceof ApiError && cause.status === 0) { setUncertain(true); await reconcile(); }
        setActionError("Could not confirm this action. Review the comments before trying again.");
      }
    } finally { pending.current = false; if (active.current) setBusy(false); }
  }

  return <section className={workPanel} aria-labelledby="comments-title">
    <h2 id="comments-title" className="workspace-section-title">Comments</h2>
    {denied ? <p role="alert">Comments are no longer available to you.</p> : <>
      {query.isPending && <p role="status">Loading comments…</p>}
      {query.isError && <div role="alert"><p>Could not load comments.</p><button className={workButton} onClick={() => void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())}>Retry comments</button></div>}
      {query.isSuccess && !comments.length && <p role="status">No comments yet.</p>}
      <ol className="divide-y divide-stone-200">{comments.map(comment => {
        const own = comment.author.memberId === membership?.id;
        const canEdit = canWrite && own && !comment.deletedAt;
        const canModerate = membership?.role === "owner" && !own && !comment.deletedAt;
        return <li key={comment.id} className="workspace-comment">
          <WorkspaceAvatar name={comment.author.displayName ?? "Former member"} />
          <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-baseline gap-x-2 text-sm"><strong className="[overflow-wrap:anywhere]">{comment.author.displayName ?? "Former member"}</strong>
            <time dateTime={comment.createdAt}>{localTimestamp(comment.createdAt)}</time>{comment.editedAt && !comment.deletedAt && <span>(edited)</span>}</div>
          {comment.deletedAt ? <p className="italic text-stone-600">Comment deleted.</p> : <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{comment.body}</p>}
          {canEdit && <div className="flex flex-wrap gap-2"><button className="workspace-text-button disabled:opacity-60" disabled={busy || uncertain || Boolean(edit)} onClick={event => { returnFocus.current = event.currentTarget; setEdit({ baseline: comment, body: comment.body ?? "", latest: undefined, error: "" }); }}>Edit comment</button>
            <button className="workspace-text-button workspace-danger disabled:opacity-60" disabled={busy || uncertain} onClick={() => void remove(comment)}>Delete comment</button></div>}
          {canModerate && <button className="workspace-text-button" disabled={busy || uncertain} onClick={event => { returnFocus.current = event.currentTarget; setModerating(comment); moderation.reset(); }}>Moderate comment</button>}
          </div>
        </li>;
      })}</ol>
      {query.hasNextPage && <button className={workButton} disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{query.isFetchingNextPage ? "Loading…" : "Load more comments"}</button>}
      {actionError && <p role="alert">{actionError}</p>}
      {uncertain && <button className={workButton} onClick={async () => { await reconcile(); setUncertain(false); }}>I reviewed the refreshed comments</button>}
      {canWrite && <form className="workspace-composer" onSubmit={composer.handleSubmit(create)}>
        <label htmlFor="new-comment" className="block font-medium">Add a comment</label>
        <textarea id="new-comment" className={workInput} rows={3} aria-invalid={Boolean(composer.formState.errors.body)}
          aria-describedby={composer.formState.errors.body ? "comment-count comment-error" : "comment-count"} {...composer.register("body")} />
        <p id="comment-count" className="text-sm text-stone-600">{count(composerBody ?? "")} / 5,000 characters</p>
        {composer.formState.errors.body && <p id="comment-error" role="alert">{composer.formState.errors.body.message}</p>}
        <button className="workspace-primary-action disabled:opacity-60" disabled={busy || uncertain}>{busy ? "Posting…" : "Post comment"}</button>
      </form>}
      {edit && <div role="dialog" aria-modal="false" aria-labelledby="edit-comment-title" onKeyDown={dismissDialog} className="space-y-2 rounded-xl border border-stone-300 p-4">
        <h3 id="edit-comment-title" className="font-semibold">Edit comment</h3>
        <label htmlFor="edit-comment" className="block font-medium">Comment text</label>
        <textarea ref={editInput} id="edit-comment" className={workInput} rows={4} aria-invalid={!valid(edit.body, 5000)}
          aria-describedby={valid(edit.body, 5000) ? "edit-comment-count" : "edit-comment-count edit-comment-error"}
          value={edit.body} onChange={event => setEdit({ ...edit, body: event.target.value })} />
        <p id="edit-comment-count" className="text-sm">{count(edit.body)} / 5,000 characters · Reviewed version {edit.baseline.version}</p>
        {!valid(edit.body, 5000) && <p id="edit-comment-error" role="alert">Enter 1–5,000 characters.</p>}
        {edit.error && <p role="alert">{edit.error}</p>}
        {edit.latest && !edit.latest.deletedAt && <><p className="whitespace-pre-wrap [overflow-wrap:anywhere]">Current comment: {edit.latest.body}</p>
          <button className={workButton} onClick={() => setEdit({ ...edit, baseline: edit.latest!, latest: undefined, error: "" })}>Use current version for my draft</button></>}
        <div className="flex flex-wrap gap-2"><button className={workButton} disabled={busy || uncertain || edit.latest !== undefined || !valid(edit.body, 5000)} onClick={() => void saveEdit()}>Save edit</button>
          <button className={workButton} onClick={closeDialog}>Cancel</button></div>
      </div>}
      {moderating && <form role="dialog" aria-modal="false" aria-labelledby="moderation-comment-title" onKeyDown={dismissDialog} className="space-y-2 rounded-xl border border-stone-300 p-4" onSubmit={moderation.handleSubmit(({ body }) => void remove(moderating, true, body))}>
        <h3 id="moderation-comment-title" className="font-semibold">Moderate comment</h3>
        <label htmlFor="moderation-reason" className="block font-medium">Moderation reason</label>
        <textarea id="moderation-reason" className={workInput} rows={3} aria-invalid={Boolean(moderation.formState.errors.body)}
          aria-describedby={moderation.formState.errors.body ? "moderation-reason-count moderation-reason-error" : "moderation-reason-count"}
          {...reasonField} ref={event => { reasonField.ref(event); reasonInput.current = event; }} />
        <p id="moderation-reason-count" className="text-sm">{count(reason ?? "")} / 500 characters</p>
        {moderation.formState.errors.body && <p id="moderation-reason-error" role="alert">{moderation.formState.errors.body.message}</p>}
        <div className="flex flex-wrap gap-2"><button className={workButton} disabled={busy}>Confirm moderation</button>
          <button type="button" className={workButton} onClick={closeDialog}>Cancel</button></div>
      </form>}
    </>}
  </section>;
}
