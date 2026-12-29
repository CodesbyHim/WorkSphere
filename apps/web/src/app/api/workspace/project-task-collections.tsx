"use client";

import { useId, useState, type ReactNode } from "react";
import Link from "next/link";
import type { WorkspaceRole } from "./workspace-context";
import { AssigneePicker } from "./project-people";
import { priorities, statuses, useWorkCollection, useWorkReference, type Milestone, type Task, type TaskFilters } from "./project-work-queries";
import { Notice } from "./workspace-notice";

export const workPanel = "min-w-0 space-y-4 rounded-2xl border border-stone-200 bg-white p-4 shadow-sm sm:p-8";
export const workInput = "mt-1 block w-full min-w-0 rounded-lg border border-stone-300 bg-white px-3 py-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700";
export const workButton = "rounded-lg border border-stone-300 px-3 py-2 font-medium hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 disabled:opacity-60";
export const workLink = "text-teal-800 underline [overflow-wrap:anywhere]";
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

  return <WorkTaskList base={base} filters={active} title="Tasks" label="tasks"
    empty={Object.keys(active).length ? "No tasks match the current filters." : "No tasks yet."}
    action={writer && <Link className="workspace-primary-action" href={`/api/workspace/${base}/tasks/new`}>New task</Link>}>
    <div className="grid min-w-0 gap-3 text-sm min-[360px]:grid-cols-2 xl:grid-cols-3 [&_select]:text-base">
      {select("status", "Filter tasks by status", [["", "All statuses"], ...statuses.map((v): [string, string] => [v, v.replaceAll("_", " ")])])}
      {select("priority", "Filter tasks by priority", [["", "All priorities"], ...priorities.map((v): [string, string] => [v, v])])}
      {select("overdue", "Filter tasks by overdue status", [["", "Any due status"], ["true", "Overdue"], ["false", "Not overdue"]])}
      <MilestonePicker base={base} value={active.milestoneId ?? ""} onChange={v => setFilter("milestoneId", v)} filter />
      <ParentFilter key={reset} base={base} value={active.parentId ?? ""} onChange={v => setFilter("parentId", v)} />
      {writer ? <div className="min-w-0 min-[360px]:col-span-2 xl:col-span-1">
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
    <button type="button" className={workButton} onClick={() => { setFilters({}); setAssigneeName(""); setReset(v => v + 1); }}>Clear filters</button>
  </WorkTaskList>;
}

export function WorkTaskList({ base, filters, title, label, empty, action, children }: {
  base: string; filters: TaskFilters; title: string; label: string; empty: string; action?: ReactNode; children?: ReactNode;
}) {
  const id = useId();
  const query = useWorkCollection<Task>(base, "tasks", filters);
  return <section className={workPanel} aria-labelledby={id}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-xl font-semibold" id={id}>{title}</h2>
      {!query.denied && action}
    </div>
    {!query.denied && children}
    {query.rows.length > 0 && <ul className="divide-y divide-stone-200">
      {query.rows.map(task => <li key={task.id} className="space-y-1 py-3">
        <a className={workLink} href={`/api/workspace/${base}/tasks/${task.id}`}>{task.title}</a>
        <p className="text-sm text-stone-600 [overflow-wrap:anywhere]">
          {task.status.replaceAll("_", " ")} · {task.priority} · {dueDate(task.dueOn)} · {task.assigneeId
            ? task.assignee?.member.user.displayName ?? "Existing assignment" : "Unassigned"}
        </p>
      </li>)}
    </ul>}
    {query.isSuccess && !query.rows.length ? <Notice>{empty}</Notice> : <CollectionPages query={query} label={label} />}
  </section>;
}
