"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/auth-client";
import { DirectoryPages, useDirectoryFilters } from "./directory-controls";
import { statuses } from "./project-work-queries";
import type { WorkspaceRole } from "./workspace-context";
import { WorkBadge, workLabel } from "./workspace-primitives";
import { useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";
import { dueDate } from "./work-dates";

type TaskRow = { id: string; title: string; projectId: string; project: { title: string };
  dueOn: string | null; status: string; priority: string };
type Summary = { asOfDate: string; projectCount: number; open: number; completed: number; inProgress: number;
  overdue: number; pastDue: TaskRow[]; upcoming: TaskRow[];
  projects: { id: string; title: string; completed: number; total: number }[] };

function TaskLink({ base, task }: { base: string; task: TaskRow }) {
  return <Link prefetch={false} className="workspace-text-link" href={`${base}/${task.projectId}/tasks/${task.id}`}>{task.title}</Link>;
}

function Deadlines({ base, title, tasks, empty }: { base: string; title: string; tasks: TaskRow[]; empty: string }) {
  return <section className="min-w-0"><h3>{title}</h3>
    {tasks.length ? <ul className="workspace-summary-list">{tasks.map(task => <li key={task.id}>
      <div><TaskLink base={base} task={task} /><small>{task.project.title}</small></div>
      <time dateTime={task.dueOn?.slice(0, 10)}>{dueDate(task.dueOn)}</time>
    </li>)}</ul> : <p className="text-sm text-stone-600">{empty}</p>}
  </section>;
}

const summaryTitles = { owner: "Project overview", manager: "Delivery overview", member: "Assigned work", auditor: "Read-only review" };

function Metric({ label, value, attention }: { label: string; value: number; attention?: boolean }) {
  return <div data-attention={attention}><dt>{label}</dt><dd>{value}</dd></div>;
}

export function DashboardOverview({ organizationId, role }: { organizationId: string; role: WorkspaceRole }) {
  const session = useWorkspaceQuerySession();
  const path = `organizations/${organizationId}`;
  const base = `/api/workspace/${path}/projects`;
  const query = useQuery({ queryKey: [...workspaceKeys.organization(session, organizationId), "dashboard", role],
    gcTime: 0, queryFn: ({ signal }) => apiRequest<Summary>(`${path}/dashboard`, "GET", undefined, { signal }) });
  const member = role === "member";
  const summary = query.isError ? undefined : query.data;
  return <>
    {query.isError ? <div className="workspace-surface"><p role="alert">Could not load the workspace summary.</p>
      <button className="workspace-header-button" onClick={() => void query.refetch()}>Retry summary</button></div>
      : summary ? <section className="workspace-surface" aria-labelledby="summary-title">
        <h2 className="workspace-section-title" id="summary-title">{summaryTitles[role]}</h2>
        <p className="text-sm text-stone-600">{member ? "Your assignments" : "Projects with an active personal grant"} · <time dateTime={summary.asOfDate}>{dueDate(summary.asOfDate)} UTC</time></p>
        <dl className="workspace-metrics">
          <Metric label={member ? "Assigned tasks" : "Projects with access"} value={member ? summary.open + summary.completed : summary.projectCount} />
          <Metric label={member ? "In progress" : "Open tasks"} value={member ? summary.inProgress : summary.open} />
          <Metric label="Overdue" value={summary.overdue} attention={summary.overdue > 0} />
          <Metric label="Completed" value={summary.completed} />
        </dl>
      </section> : <p role="status">Loading work summary…</p>}
    {member && <AssignedTasks organizationId={organizationId} />}
    {summary && <section className="workspace-surface workspace-summary-columns" aria-label="Delivery details">
      <Deadlines base={base} title="Overdue work" tasks={summary.pastDue} empty="No overdue tasks." />
      <Deadlines base={base} title="Upcoming deadlines" tasks={summary.upcoming} empty="No upcoming task deadlines." />
      {!member && <section><h3>Project progress</h3>{summary.projectCount > summary.projects.length && <p className="text-sm text-stone-600">Showing {summary.projects.length} of {summary.projectCount} projects.</p>}{summary.projects.length ? <ul className="workspace-summary-list">
        {summary.projects.map(project => <li key={project.id}><div><strong>{project.title}</strong>
          <small>{project.total ? `${project.completed} of ${project.total} completed` : "No tasks yet"}</small>
          {project.total > 0 && <progress className="workspace-progress" aria-label={`${project.title} completion`} max={project.total} value={project.completed} />}
          {role === "auditor" && <Link prefetch={false} className="workspace-text-link block" href={`${base}/${project.id}/audit`}>Review project history<span className="sr-only"> for {project.title}</span></Link>}
        </div></li>)}</ul> : <p className="text-sm text-stone-600">No projects to review.</p>}</section>}
    </section>}
  </>;
}

export function AssignedTasks({ organizationId }: { organizationId: string }) {
  const session = useWorkspaceQuerySession();
  const directory = useDirectoryFilters();
  const { status, search } = directory.filters;
  const params = new URLSearchParams({ limit: "20" });
  if (search) params.set("search", search);
  if (status) params.set("status", status);
  if (directory.cursor) params.set("cursor", directory.cursor);
  const path = `organizations/${organizationId}`;
  const query = useQuery({ queryKey: [...workspaceKeys.organization(session, organizationId), "dashboard", "assignments", params.toString()],
    gcTime: 0, queryFn: ({ signal }) => apiRequest<{ data: TaskRow[]; nextCursor: string | null }>(
      `${path}/assigned-tasks?${params}`, "GET", undefined, { signal }) });
  return <section className="workspace-surface space-y-3" aria-labelledby="assigned-title">
    <h2 className="workspace-section-title" id="assigned-title">Assigned tasks</h2>
    <div className="workspace-assignment-filters"><label>Search by title<input type="search" className="workspace-input" maxLength={120}
      value={directory.search} onChange={e => directory.setSearch(e.target.value)} /></label>
      <label>Status<select className="workspace-input" value={status} onChange={e => directory.setStatus(e.target.value)}>
        <option value="">All statuses</option>{statuses.map(value => <option key={value} value={value}>{workLabel(value)}</option>)}</select></label></div>
    {query.isError ? <div><p role="alert">Could not load your assigned tasks.</p><button className="workspace-header-button" onClick={() => void query.refetch()}>Retry tasks</button></div>
      : query.isPending ? <p role="status">Loading assigned tasks…</p>
      : query.data.data.length ? <ul className="workspace-summary-list">{query.data.data.map(task => <li key={task.id}>
        <div><TaskLink base={`/api/workspace/${path}/projects`} task={task} /><small>{task.project.title}</small></div>
        <div className="flex flex-wrap items-center gap-2"><WorkBadge value={task.status} /><WorkBadge value={task.priority} />
          <span>{dueDate(task.dueOn)}</span></div></li>)}</ul> :
      <p role="status">{search || status ? "No assigned tasks match these filters." : "You have no assigned tasks."}</p>}
    <DirectoryPages directory={directory} nextCursor={query.data?.nextCursor} label="Assigned task pages" />
  </section>;
}
