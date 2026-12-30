"use client";

import { useId, useState, type ReactNode } from "react";
import Link from "next/link";
import type { WorkspaceRole } from "./workspace-context";
import { AssigneePicker } from "./project-people";
import { priorities, statuses, useWorkCollection, useWorkReference, type Milestone, type Task, type TaskFilters } from "./project-work-queries";
import { Notice } from "./workspace-notice";
import { WorkBadge, WorkspaceAvatar, WorkspaceIcon, workLabel } from "./workspace-primitives";

export const workPanel = "workspace-surface space-y-4";
export const workInput = "workspace-input";
export const workButton = "workspace-header-button disabled:opacity-60";
export const workLink = "workspace-text-link";
export const canManageWork = (role: WorkspaceRole | null | undefined) => role === "owner" || role === "manager";
export const dueDate = (value: string | null) => value?.slice(0, 10) || "No due date";

export function CollectionPages({ query, label }: {
  query: Pick<ReturnType<typeof useWorkCollection>, "isPending" | "isError" | "isFetching" | "isFetchingNextPage" | "hasNextPage" | "fetchNextPage" | "refetch" | "isFetchNextPageError" | "denied">;
  label: string;
}) {
  if (query.denied) return <Notice error>These {label} are no longer available to you.</Notice>;
  if (query.isPending) return <Notice>Loading {label}…</Notice>;
  if (query.isError) return <div role="alert">
    <p>Could not load {label}.</p>
    <button type="button" className={workButton} disabled={query.isFetching} onClick={() => {
      if (query.isFetchNextPageError) void query.fetchNextPage();
      else void query.refetch();
    }}>Retry {label}</button>
  </div>;
  return query.hasNextPage ? <button type="button" className={workButton} disabled={query.isFetchingNextPage}
    onClick={() => void query.fetchNextPage()}>{query.isFetchingNextPage ? "Loading…" : `Load more ${label}`}</button>
    : <p role="status" className="text-sm text-stone-600">All {label} loaded.</p>;
}

export function MilestonePicker({ base, value, onChange, filter = false }: {
  base: string; value: string; onChange: (value: string) => void; filter?: boolean;
}) {
  const query = useWorkCollection<Milestone>(base, "milestones");
  const outside = value && value !== "none" && !query.rows.some(row => row.id === value);
  const reference = useWorkReference<{ milestone: Milestone }>(base, "milestones", outside && !query.denied ? value : null);
  return <div className="min-w-0 space-y-2">
    <label className="block">{filter ? "Filter tasks by milestone" : "Milestone"}
      <select className={workInput} value={value} onChange={e => onChange(e.target.value)} disabled={query.denied}>
        <option value="">{filter ? "All milestones" : "No milestone"}</option>
        {filter && <option value="none">No milestone</option>}
        {outside && <option value={value} disabled>{reference.data?.milestone?.title ?? "Selected milestone (unavailable in this list)"}</option>}
        {query.rows.map(row => <option key={row.id} value={row.id}>{row.title}</option>)}
      </select>
    </label>
    {(query.isPending || query.isError || query.hasNextPage) && <CollectionPages query={query} label="milestones" />}
  </div>;
}

function ParentFilter({ base, value, onChange }: { base: string; value: string; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false);
  return <div className="min-w-0 space-y-2">
    <label className="block">Filter tasks by parent
      <select className={workInput} value={value === "none" ? "none" : open || value ? "choose" : ""} onChange={e => {
        const next = e.target.value;
        setOpen(next === "choose");
        onChange(next === "choose" ? "" : next);
      }}>
        <option value="">All tasks</option>
        <option value="none">Top-level tasks</option>
        <option value="choose">Children of a parent task</option>
      </select>
    </label>
    {(open || value && value !== "none") && <ParentChoices base={base} value={value} onChange={onChange} />}
  </div>;
}

function ParentChoices({ base, value, onChange }: { base: string; value: string; onChange: (value: string) => void }) {
  const query = useWorkCollection<Task>(base, "tasks", { parentId: "none" });
  return <div className="space-y-2">
    <label className="block">Parent task
      <select className={workInput} value={value} onChange={e => onChange(e.target.value)} disabled={query.denied}>
        <option value="">Choose a parent task</option>
        {value && !query.rows.some(row => row.id === value) && <option value={value} disabled>Selected parent (unavailable in this list)</option>}
        {query.rows.map(row => <option key={row.id} value={row.id}>{row.title}</option>)}
      </select>
    </label>
    {(query.isPending || query.isError || query.hasNextPage) && <CollectionPages query={query} label="parent tasks" />}
  </div>;
}

export function ProjectTasks({ base, role, membershipId }: { base: string; role: WorkspaceRole | null; membershipId?: string }) {
  const [filters, setFilters] = useState<TaskFilters>(() => role === "member" && membershipId ? { assigneeId: membershipId } : {});
  const [assigneeName, setAssigneeName] = useState("");
  const [reset, setReset] = useState(0);
  const writer = canManageWork(role);
  const milestones = useWorkCollection<Milestone>(base, "milestones");
  const active = { ...filters };
  if (!writer && active.assigneeId !== "none" && !(role === "member" && active.assigneeId === membershipId)) delete active.assigneeId;
  function setFilter(field: keyof TaskFilters, value: string) {
    setFilters(previous => {
      const next = { ...previous };
      if (value) next[field] = value;
      else delete next[field];
      return next;
    });
  }
  const select = (field: "status" | "priority" | "overdue", label: string, options: [string, string][]) =>
    <label className="block min-w-0">{label}
      <select className={workInput} value={active[field] ?? ""} onChange={e => setFilter(field, e.target.value)}>
        {options.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
      </select>
    </label>;

  const activeCount = Object.keys(active).length;
  return <WorkTaskList base={base} filters={active} title="Tasks" label="tasks" sectionId="project-tasks"
    milestones={milestones.rows}
    empty={Object.keys(active).length ? "No tasks match the current filters." : "No tasks yet."}
    action={writer && <Link className="workspace-primary-action" href={`/api/workspace/${base}/tasks/new`}><WorkspaceIcon name="plus" />New task</Link>}>
    <details className="workspace-task-filters">
      <summary><WorkspaceIcon name="filter" />Filters{activeCount > 0 && <span className="workspace-filter-count">{activeCount} active</span>}<WorkspaceIcon name="chevron" size={16} /></summary>
      <div className="workspace-filter-fields">
      {select("status", "Filter tasks by status", [["", "All statuses"], ...statuses.map((v): [string, string] => [v, workLabel(v)])])}
      {select("priority", "Filter tasks by priority", [["", "All priorities"], ...priorities.map((v): [string, string] => [v, workLabel(v)])])}
      {select("overdue", "Filter tasks by overdue status", [["", "Any due status"], ["true", "Overdue"], ["false", "Not overdue"]])}
      <MilestonePicker base={base} value={active.milestoneId ?? ""} onChange={v => setFilter("milestoneId", v)} filter />
      <ParentFilter key={reset} base={base} value={active.parentId ?? ""} onChange={v => setFilter("parentId", v)} />
      {writer ? <div className="workspace-filter-assignee">
          <AssigneePicker key={reset} base={base} value={active.assigneeId ?? ""} name={assigneeName} filter
            onChange={(id, name) => { setAssigneeName(name); setFilter("assigneeId", id); }} />
        </div>
        : <label className="block">Filter tasks by assignee
          <select className={workInput} value={active.assigneeId ?? ""} onChange={e => setFilter("assigneeId", e.target.value)}>
            <option value="">All assignees</option><option value="none">Unassigned</option>
            {role === "member" && membershipId && <option value={membershipId}>Assigned to me</option>}
          </select>
        </label>}
      </div>
      <button type="button" className="workspace-text-button" onClick={() => { setFilters({}); setAssigneeName(""); setReset(v => v + 1); }}>Clear filters</button>
    </details>
  </WorkTaskList>;
}

export function WorkTaskList({ base, filters, title, label, empty, action, children, sectionId, milestones = [] }: {
  base: string; filters: TaskFilters; title: string; label: string; empty: string; action?: ReactNode; children?: ReactNode;
  sectionId?: string; milestones?: Milestone[];
}) {
  const id = useId();
  const query = useWorkCollection<Task>(base, "tasks", filters);
  const milestoneTitles = new Map(milestones.map(row => [row.id, row.title]));
  const taskTitles = new Map(query.rows.map(row => [row.id, row.title]));
  return <section className={workPanel} aria-labelledby={id} id={sectionId}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="workspace-section-title" id={id}>{title}</h2>
      {!query.denied && action}
    </div>
    {!query.denied && children}
    {query.rows.length > 0 && <ul className="workspace-task-list">
      {query.rows.map(task => {
        const assignee = task.assignee?.member.user.displayName;
        const milestone = task.milestoneId && milestoneTitles.get(task.milestoneId);
        const parent = task.parentId && taskTitles.get(task.parentId);
        return <li key={task.id} className="workspace-task-row">
          <div className="workspace-task-name">
            <a href={`/api/workspace/${base}/tasks/${task.id}`}>{task.title}</a>
            {milestone && <span><WorkspaceIcon name="flag" size={13} />{milestone}</span>}
            {task.parentId && <span>{parent ? `Subtask of ${parent}` : "Subtask"}</span>}
          </div>
          <div className="workspace-task-badges"><WorkBadge value={task.status} /><WorkBadge value={task.priority} /></div>
          <span className="workspace-task-assignee">{assignee && <WorkspaceAvatar name={assignee} />}
            {task.assigneeId ? assignee ?? "Existing assignment" : "Unassigned"}
          </span>
          <span className="workspace-task-date"><WorkspaceIcon name="calendar" size={14} />{task.dueOn
            ? <time dateTime={dueDate(task.dueOn)}>{dueDate(task.dueOn)}</time> : "No due date"}</span>
        </li>;
      })}
    </ul>}
    {query.isSuccess && !query.rows.length ? <Notice>{empty}</Notice> : <CollectionPages query={query} label={label} />}
  </section>;
}
