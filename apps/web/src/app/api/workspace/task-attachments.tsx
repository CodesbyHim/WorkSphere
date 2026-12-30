"use client";

import { localTimestamp } from "./work-dates";

import { WorkspaceIcon } from "./workspace-primitives";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ApiError, apiRequest, apiUpload } from "@/lib/auth-client";
import type { OrganizationAccess } from "./workspace-context";
import { isAccessError, invalidateWorkspaceQueries, useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";
import { canManageWork, workButton, workInput, workPanel } from "./project-task-collections";

type Attachment = { id: string; filename: string; contentType: string; sizeBytes: number; createdAt: string };
type Directory = { data: Attachment[]; nextCursor: string | null };
const maxBytes = 10_485_760;
const allowed = new Map<string, string>([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"],
  [".pdf", "application/pdf"], [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"], [".csv", "text/csv"],
]);
const formatSize = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024
  ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
const message = (error: unknown) => error instanceof ApiError && error.status === 413 ? "Files must be 10 MiB or smaller."
  : error instanceof ApiError && error.code === "STORAGE_UNAVAILABLE" ? "Attachment storage is temporarily unavailable. Try again."
  : isAccessError(error) ? "You do not have permission to manage or view these attachments."
  : error instanceof ApiError && [400, 415, 422].includes(error.status) ? "The file type or file contents are not supported."
    : error instanceof ApiError && error.status === 429 ? "Uploads are busy. Wait briefly and try again."
      : "The attachment request failed. Try again.";

export function TaskAttachments({ base, taskId, membership }: {
  base: string; taskId: string; membership: OrganizationAccess["membership"];
}) {
  const client = useQueryClient();
  const session = useWorkspaceQuerySession();
  const [, organizationId, , projectId] = base.split("/");
  const path = `${base}/tasks/${taskId}/attachments`;
  const key = [...workspaceKeys.project(session, organizationId, projectId), "tasks", taskId, "attachments"] as const;
  const canWrite = canManageWork(membership?.role);
  const input = useRef<HTMLInputElement>(null);
  const [busyAction, setBusyAction] = useState<"upload" | "download" | "delete" | null>(null);
  const busy = busyAction !== null;
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const directory = useQuery({ queryKey: key, gcTime: 0, queryFn: ({ signal }) =>
    apiRequest<Directory>(`${path}?limit=50`, "GET", undefined, { signal }) });
  const denied = isAccessError(directory.error);
  const rows = directory.data?.data ?? [];

  async function refresh() {
    await invalidateWorkspaceQueries(client, key);
    await client.refetchQueries({ queryKey: key, type: "active" });
  }

  async function upload(file?: File) {
    if (!file || busy) return;
    setError(""); setNotice("");
    if (file.size < 1 || file.size > maxBytes) {
      setError("Choose a file larger than 0 bytes and no larger than 10 MiB.");
      if (input.current) input.current.value = "";
      return;
    }
    const extension = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
    const contentType = allowed.get(extension);
    if (!contentType || file.type && file.type !== contentType) {
      setError("Choose a PNG, JPEG, WebP, PDF, DOCX, XLSX, or CSV file with a matching file type.");
      if (input.current) input.current.value = "";
      return;
    }
    setBusyAction("upload");
    try {
      await apiUpload<{ attachment: Attachment }>(path, file, file.name, contentType);
      await refresh();
      setNotice("Attachment uploaded.");
    } catch (cause) { setError(message(cause)); }
    finally { setBusyAction(null); if (input.current) input.current.value = ""; }
  }

  async function download(attachment: Attachment) {
    if (busy) return;
    setBusyAction("download"); setError(""); setNotice("");
    try {
      const result = await apiRequest<{ url: string; expiresInSeconds: number }>(`${path}/${attachment.id}/download`);
      const url = new URL(result.url);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password ||
          !Number.isInteger(result.expiresInSeconds) || result.expiresInSeconds < 1 || result.expiresInSeconds > 60) {
        throw new Error("Invalid temporary download response");
      }
      const anchor = document.createElement("a");
      anchor.href = url.href; anchor.rel = "noreferrer"; anchor.referrerPolicy = "no-referrer";
      anchor.target = "_blank"; anchor.click();
      setNotice("Download opened. The link expires shortly.");
    } catch (cause) { setError(message(cause)); }
    finally { setBusyAction(null); }
  }

  async function remove(attachment: Attachment) {
    if (busy || !window.confirm(`Delete “${attachment.filename}” from this task?`)) return;
    setBusyAction("delete"); setError(""); setNotice("");
    try {
      await apiRequest(`${path}/${attachment.id}`, "DELETE");
      await refresh();
      setNotice("Attachment deletion requested.");
    } catch (cause) { setError(message(cause)); }
    finally { setBusyAction(null); }
  }

  return <section className={workPanel} aria-labelledby="attachments-title">
    <h2 id="attachments-title" className="workspace-section-title">Attachments</h2>
    {canWrite && <div className="workspace-attachment-upload">
      <label className="block min-w-0 text-sm font-medium">Choose a file
        <input aria-describedby="attachment-types" ref={input} type="file" className={workInput} disabled={busy}
          accept=".png,.jpg,.jpeg,.webp,.pdf,.docx,.xlsx,.csv"
          onChange={event => void upload(event.currentTarget.files?.[0])} />
      </label>
      <p id="attachment-types" className="text-sm text-stone-600">Uploads when selected. PNG, JPEG, WebP, PDF, DOCX, XLSX, or CSV · up to 10 MiB.</p>
      {busyAction === "upload" && <progress className="workspace-progress workspace-analytics-progress" aria-label="Uploading attachment" />}
    </div>}
    {busy && <span role="status">{busyAction === "upload" ? "Uploading…" : busyAction === "download" ? "Preparing download…" : "Requesting deletion…"}</span>}
    {notice && <p role="status" className="text-teal-800">{notice}</p>}
    {error && <p role="alert" className="text-red-700">{error}</p>}
    {denied ? <p role="alert">Attachments are unavailable for your current project access.</p>
      : directory.isPending ? <p role="status">Loading attachments…</p>
        : directory.isError ? <div><p role="alert">{directory.error instanceof ApiError && directory.error.code === "STORAGE_UNAVAILABLE" ? "Attachment storage is temporarily unavailable." : "Could not load attachments."}</p>
          <button type="button" className={workButton} onClick={() => void directory.refetch()}>Retry attachments</button></div>
          : !rows.length ? <p role="status">No attachments yet.</p>
            : <ul className="divide-y divide-stone-200">{rows.map(attachment => <li key={attachment.id}
              className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="flex min-w-0 items-start gap-2"><span className="workspace-project-symbol"><WorkspaceIcon name="paperclip" /></span>
                <div className="min-w-0"><p className="break-words font-medium">{attachment.filename}</p>
                  <p className="text-sm text-stone-600 [overflow-wrap:anywhere]">{formatSize(attachment.sizeBytes)} · {attachment.contentType} · <time dateTime={attachment.createdAt}>{localTimestamp(attachment.createdAt)}</time></p></div></div>
              <div className="flex flex-wrap gap-2"><button type="button" className={workButton} disabled={busy}
                aria-label={`Download ${attachment.filename}`} onClick={() => void download(attachment)}>Download</button>
                {canWrite && <button type="button" className="workspace-text-button workspace-danger disabled:opacity-60" disabled={busy}
                  aria-label={`Delete ${attachment.filename}`} onClick={() => void remove(attachment)}>Delete</button>}</div>
            </li>)}</ul>}
  </section>;
}
