"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { ApiError, apiRequest, getSessionGeneration } from "@/lib/auth-client";
import type { WorkspaceRole } from "./workspace-context";
import { CollectionPages, WorkTaskList, canManageWork, dueDate, workButton, workInput, workLink, workPanel } from "./project-task-collections";
import { useProjectWorkKey, useProjectWorkLive, useWorkCollection, useWorkReference, type Milestone } from "./project-work-queries";
import { Notice } from "./workspace-notice";
import { WorkspaceIcon } from "./workspace-primitives";
import { reconcileWorkspaceQueries, invalidateWorkspaceQueries, isAccessError, useWorkspaceQuerySession } from "./workspace-query";

const milestoneForm = z.object({
  title: z.string().trim().min(1, "Enter a milestone title.").max(200, "Use 200 characters or fewer."),
  dueOn: z.union([z.literal(""), z.iso.date()]).refine(value => !value || value >= "0001-01-01", "Enter a valid due date."),
});

function MilestoneForm({ base, milestone, onSaved, onCancel }: {
  base: string; milestone?: Milestone; onSaved: (milestone: Milestone) => void; onCancel?: () => void;
}) {
  const initial = useRef({ title: milestone?.title ?? "", dueOn: milestone?.dueOn?.slice(0, 10) ?? "" });
  const { register, handleSubmit, reset, setFocus, formState: { errors, isDirty, isSubmitting } } = useForm({
    resolver: zodResolver(milestoneForm), defaultValues: initial.current,
  });
  const [error, setError] = useState("");
  const id = useId();
  const client = useQueryClient();
  const session = useWorkspaceQuerySession();
  const projectKey = useProjectWorkKey(base);
  const editing = Boolean(milestone);
  useEffect(() => {
    if (editing) setFocus("title");
  }, [editing, setFocus]);
  useEffect(() => {
    if (!isDirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    const change = (event: Event) => {
      if (!window.confirm("Discard your unsaved milestone changes?")) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    window.addEventListener("worksphere-organization-changing", change);
    return () => {
      window.removeEventListener("beforeunload", warn);
      window.removeEventListener("worksphere-organization-changing", change);
    };
  }, [isDirty]);

  const submit = handleSubmit(async values => {
    setError("");
    const changes = {
      ...(!milestone || values.title !== initial.current.title ? { title: values.title } : {}),
      ...(!milestone || values.dueOn !== initial.current.dueOn ? { dueOn: values.dueOn || null } : {}),
    };
    if (!Object.keys(changes).length) return;
    try {
      const response = await apiRequest<{ milestone: Milestone }>(
        milestone ? `${base}/milestones/${milestone.id}` : `${base}/milestones`,
        milestone ? "PATCH" : "POST", changes,
      );
      const key = [...projectKey, "milestones"];
      const detail = { queryKey: [...key, "detail", milestone?.id], exact: true };
      if (milestone) await client.cancelQueries(detail);
      if (session.generation !== getSessionGeneration()) return;
      if (milestone) client.setQueriesData(detail, () => response);
      void reconcileWorkspaceQueries(client, key);
      reset();
      onSaved(response.milestone);
    } catch (cause) {
      if (isAccessError(cause) && !(cause instanceof ApiError && cause.code === "REQUEST_REJECTED")) {
        void invalidateWorkspaceQueries(client, projectKey);
      }
      setError(cause instanceof ApiError && cause.status === 400
        ? "The milestone fields were rejected. Check the title and due date."
        : "Could not confirm the milestone was saved. Your draft is still available.");
    }
  });

  return <form className="space-y-3" onSubmit={submit} aria-label={milestone ? "Edit milestone" : "Create milestone"} noValidate>
    <fieldset className="space-y-3" disabled={isSubmitting}>
      <div className="workspace-milestone-fields">
        <label className="min-w-0">Milestone title
          <input className={workInput} required maxLength={200} {...register("title")}
            aria-invalid={Boolean(errors.title)} aria-describedby={errors.title ? `${id}-title` : undefined} />
          {errors.title && <span role="alert" id={`${id}-title`}>{errors.title.message}</span>}
        </label>
        <label className="min-w-0">Due date
          <input className={workInput} type="date" {...register("dueOn")}
            aria-invalid={Boolean(errors.dueOn)} aria-describedby={errors.dueOn ? `${id}-date` : undefined} />
          {errors.dueOn && <span role="alert" id={`${id}-date`}>{errors.dueOn.message}</span>}
        </label>
      </div>
      {error && <Notice error>{error}</Notice>}
      <div className="flex flex-wrap gap-2">
        <button className={workButton} disabled={Boolean(milestone) && !isDirty}>
          {isSubmitting ? "Saving…" : milestone ? "Save milestone" : "Add milestone"}
        </button>
        {onCancel && <button type="button" className={workButton} onClick={() => {
          if (!isDirty || window.confirm("Discard your unsaved milestone changes?")) onCancel();
        }}>Cancel editing</button>}
      </div>
    </fieldset>
  </form>;
}

export function ProjectMilestones({ base, role }: { base: string; role: WorkspaceRole | null }) {
  const query = useWorkCollection<Milestone>(base, "milestones");
  const [saved, setSaved] = useState<Milestone>();
  return <section className={workPanel} aria-label="Milestones" id="project-milestones">
    <h2 className="workspace-section-title">Milestones</h2>
    {query.rows.length > 0 && <ul className="workspace-milestone-list">
      {query.rows.map(row => <li key={row.id}>
        <a className="workspace-milestone-link" aria-label={row.title} aria-describedby={`milestone-date-${row.id}`} href={`/api/workspace/${base}/milestones/${row.id}`}>
          <span className="workspace-project-symbol"><WorkspaceIcon name="flag" /></span>
          <span className="min-w-0"><strong>{row.title}</strong><span className="workspace-task-date" id={`milestone-date-${row.id}`}>
            {row.dueOn ? <time dateTime={row.dueOn.slice(0, 10)}>{dueDate(row.dueOn)}</time> : "No due date"}
          </span></span>
          <WorkspaceIcon name="arrow" size={16} />
        </a>
      </li>)}
    </ul>}
    {query.isSuccess && !query.rows.length ? <Notice>No milestones yet.</Notice> : <CollectionPages query={query} label="milestones" />}
    {!query.denied && saved && <Notice>Milestone added. {!query.rows.some(row => row.id === saved.id) &&
      <a className={workLink} href={`/api/workspace/${base}/milestones/${saved.id}`}>{saved.title}</a>}</Notice>}
    {!query.denied && canManageWork(role) && <MilestoneForm base={base} onSaved={setSaved} />}
  </section>;
}

export function MilestonePage({ base, milestoneId, role }: { base: string; milestoneId: string; role: WorkspaceRole | null }) {
  useProjectWorkLive(base);
  const query = useWorkReference<{ milestone: Milestone }>(base, "milestones", milestoneId);
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);
  function finish() {
    setEditing(false);
    // The edit trigger returns after the form closes.
    requestAnimationFrame(() => editButton.current?.focus());
  }
  if (isAccessError(query.error)) return <Notice error>This milestone is no longer available to you.</Notice>;
  const milestone = query.data?.milestone;
  if (!milestone) return query.isError
    ? <div><Notice error>Could not load the milestone.</Notice><button className={workButton} onClick={() => void query.refetch()}>Retry milestone</button></div>
    : <Notice>Loading milestone…</Notice>;
  return <div className="space-y-6">
    <a className={workLink} href={`/api/workspace/${base}`}>← Back to project</a>
    <section className={workPanel}>
      <h1 className="workspace-title [overflow-wrap:anywhere]">{milestone.title}</h1>
      <p className="workspace-task-date"><WorkspaceIcon name="calendar" size={16} />{milestone.dueOn
        ? <>Due <time dateTime={milestone.dueOn.slice(0, 10)}>{dueDate(milestone.dueOn)}</time></> : "No due date"}</p>
      {query.isError && <div><Notice error>Could not refresh the milestone.</Notice><button className={workButton}
        onClick={() => void query.refetch()}>Retry milestone</button></div>}
      {saved && <Notice>Milestone saved.</Notice>}
      {canManageWork(role) && (editing
        ? <MilestoneForm base={base} milestone={milestone} onCancel={finish} onSaved={() => { setSaved(true); finish(); }} />
        : <button ref={editButton} className={workButton} onClick={() => { setSaved(false); setEditing(true); }}>Edit milestone</button>)}
    </section>
    <WorkTaskList base={base} filters={{ milestoneId }} title="Milestone tasks" label="milestone tasks" empty="No tasks are associated with this milestone." />
  </div>;
}
