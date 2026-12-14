"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest, getSessionGeneration } from "@/lib/auth-client";
import { OwnerAdministration, adminButton, adminPanel, adminPrimary } from "./organization-admin";
import { isAccessError, useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";
import { TeamPages, useTeamPages } from "./team-pages";
import { useWorkspace } from "./workspace-context";
import type { OrganizationDetail } from "./organization-queries";

type Project = { id: string; title: string; archivedAt: string | null; hasActiveGrant: boolean };
type Page = { data: Project[]; nextCursor: string | null };

export function ProjectAdministration({ organizationId }: { organizationId: string }) {
  return <OwnerAdministration organizationId={organizationId}>{organization =>
    <Directory key={organizationId} organization={organization} />
  }</OwnerAdministration>;
}

function Directory({ organization }: { organization: OrganizationDetail }) {
  const session = useWorkspaceQuerySession();
  const client = useQueryClient();
  const pages = useTeamPages();
  const { refresh } = useWorkspace();
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  const filters = { ...pages.filters, search: pages.filters.search.toLowerCase(), limit: 25 };
  const base = `organizations/${organization.id}/projects`;
  const query = useQuery({
    queryKey: workspaceKeys.projectAdministration(session, organization.id, filters),
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ search: filters.search, limit: String(filters.limit) });
      if (filters.cursor) params.set("cursor", filters.cursor);
      return apiRequest<Page>(`${base}/administration?${params}`, "GET", undefined, { signal });
    },
    gcTime: 0,
  });
  useEffect(() => {
    if (isAccessError(query.error)) refresh();
  }, [query.error, refresh]);
  const [action, setAction] = useState<{ project: Project; trigger: HTMLButtonElement } | null>(null);
  const [message, setMessage] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  if (isAccessError(query.error)) return <p role="alert">Project administration is no longer available.</p>;
  return <section className={`${adminPanel} space-y-5`}>
    <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold">Project administration</h1>
    <p>Review projects in {organization.name}. Project content requires an explicit personal access grant.</p>
    <button type="button" className={adminButton} onClick={() => void query.refetch()}>Refresh projects</button>
    {message && <p role="status">{message}</p>}
    <TeamPages pages={pages} query={query} title="administrative projects" searchLabel="Find projects by name" empty="No projects in this organization.">{rows =>
      <ul className="space-y-3">{rows.map(project => <li key={project.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-stone-200 p-4">
        <div className="min-w-0 break-words"><h2 className="font-semibold">{project.title}</h2>
          <p>{project.archivedAt ? "Archived" : "Active"} / {project.hasActiveGrant ? "Personal access granted" : "No personal access"}</p></div>
        {!project.archivedAt && (project.hasActiveGrant
          ? <Link className={adminButton} href={`/api/workspace/organizations/${organization.id}/projects/${project.id}`}>Open project</Link>
          : <button type="button" className={`${adminButton} max-w-full [overflow-wrap:anywhere]`} onClick={event => { setMessage(""); setAction({ project, trigger: event.currentTarget }); }}>Grant myself access to {project.title}</button>)}
      </li>)}</ul>
    }</TeamPages>
    {action && <RecoveryConfirmation project={action.project} trigger={action.trigger} fallback={() => heading.current?.focus()}
      close={() => setAction(null)} confirm={async () => {
        const signal = lifetime.current!.signal;
        let submitted = false;
        try {
          await apiRequest(`${base}/${action.project.id}/grants`, "POST", { membershipId: organization.membership.id });
          submitted = true;
        } catch { /* A conflict or lost response must be reconciled, never automatically retried. */ }
        if (signal.aborted || session.generation !== getSessionGeneration()) return;
        await Promise.all([
          client.invalidateQueries({ queryKey: workspaceKeys.projects(session, organization.id) }),
          client.invalidateQueries({ queryKey: [...workspaceKeys.administration(session, organization.id), "projects"] }),
        ]);
        if (signal.aborted || session.generation !== getSessionGeneration()) return;
        // Verify ordinary content authorization even if a duplicate grant or lost response occurred.
        try {
          await apiRequest(`${base}/${action.project.id}`, "GET", undefined, { signal });
          if (!signal.aborted && session.generation === getSessionGeneration()) setMessage("Personal project access confirmed. You can now open the project.");
        } catch {
          if (!signal.aborted && session.generation === getSessionGeneration()) setMessage(submitted
            ? "Access changed before it could be confirmed. Refresh the directory before trying again."
            : "Access could not be confirmed. Refresh the directory before trying again.");
        }
        if (!signal.aborted && session.generation === getSessionGeneration()) setAction(null);
      }} />}
  </section>;
}

function RecoveryConfirmation({ project, trigger, fallback, close, confirm }: {
  project: Project; trigger: HTMLButtonElement; fallback: () => void; close: () => void; confirm: () => Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const restore = useRef(fallback);
  useEffect(() => {
    const modal = dialog.current;
    modal?.showModal(); cancel.current?.focus();
    return () => { modal?.close(); if (trigger.isConnected) trigger.focus(); else restore.current(); };
  }, [trigger]);
  return <dialog ref={dialog} aria-labelledby="recovery-title" aria-describedby="recovery-description"
    className="m-auto w-[calc(100%_-_2rem)] max-w-md rounded-xl border border-stone-300 bg-white p-6 shadow-lg backdrop:bg-stone-900/50"
    onCancel={event => { event.preventDefault(); if (!pending.current) close(); }}>
    <h2 id="recovery-title" className="text-xl font-semibold">Grant yourself project access?</h2>
    <p id="recovery-description" className="mt-3 break-words">This grants your current organization membership access to {project.title}, including its project content.</p>
    {busy && <p role="status">Granting and checking access...</p>}
    {error && <p role="alert">{error}</p>}
    <div className="mt-4 flex flex-wrap justify-end gap-2">
      <button ref={cancel} type="button" className={adminButton} disabled={busy} onClick={close}>Cancel</button>
      <button type="button" className={adminPrimary} disabled={busy} onClick={() => {
        if (pending.current) return;
        pending.current = true; setBusy(true);
        void confirm().catch(() => setError("Could not check current access. Close and refresh the directory.")).finally(() => { setBusy(false); });
      }}>Confirm personal access grant</button>
    </div>
  </dialog>;
}
