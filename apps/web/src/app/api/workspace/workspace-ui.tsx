"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { apiRequest, ApiError } from "@/lib/auth-client";
import type { Project, WorkspaceRole } from "./workspace-context";
import { useLiveHint } from "./live-events";
import { OwnerGettingStarted } from "./owner-getting-started";
import { ProjectAccess } from "./project-access";
import { AssigneePicker } from "./project-people";
import { WorkflowRules } from "./workflow-rules";
import { organizationDetails, organizationProjects } from "./organization-queries";
import { invalidateWorkspaceQueries, useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";

import { Notice } from "./workspace-notice";
import { MilestonePicker, ProjectTasks, canManageWork, workInput, workLink } from "./project-task-collections";
import { ProjectMilestones } from "./project-milestones";
import { priorities, statuses, useProjectWorkKey, useProjectWorkLive, useWorkReference, type Task } from "./project-work-queries";
import { isAccessError } from "./workspace-query";

export { Notice } from "./workspace-notice";
export type { Task } from "./project-work-queries";
const humanError = (error: unknown) => error instanceof ApiError && error.status === 403 ? "You do not have permission to perform this action." : error instanceof ApiError && error.status === 404 ? "This resource is not available to you." : "Something went wrong. Please try again.";
const date = (value: string | null) => value ? new Date(value).toLocaleDateString() : "No due date";

type AnalyticsJob = { id:string;state:string;snapshotDate:string;attempts:number;errorCode?:string|null };
type AnalyticsResponse = {
  result: {
    health:{completionPercentage:number|null;statusDistribution:Record<string,number>;overdueIncomplete:number;taskCount:number;observationDate:string};
    workload:{byAssignee:Array<{assigneeId:string;open:number;overdue:number}>;unassigned:{open:number;overdue:number}};
    cycleTime:{count:number;missingHistoryCount:number;meanSeconds:number|null;medianSeconds:number|null;unit:string};
    delivery:{completedCount:number;onTimeCount:number;lateCount:number;withoutDueDateCount:number;onTimeRate:number|null;lateRate:number|null;observationPeriod:{asOf:string}};
  }|null;
  freshness:{snapshotDate:string;asOf:string|null;computedAt:string|null;stale:boolean}|null;
  job:AnalyticsJob|null;
};

export function AnalyticsPanel({ organizationId, projectId, role }: { organizationId:string;projectId:string;role:WorkspaceRole|null }) {
  const [data,setData]=useState<AnalyticsResponse|null>(null);
  const [error,setError]=useState(""); const [busy,setBusy]=useState(false); const [loading,setLoading]=useState(true);
  const generation=useRef(0);
  const base=`organizations/${organizationId}/projects/${projectId}/analytics`;
  const refresh=useCallback(async()=>{
    const request=++generation.current;
    setLoading(true);setError("");
    try{const response=await apiRequest<AnalyticsResponse>(base);if(request===generation.current){setData(response);setError("");}}
    catch(cause){if(request===generation.current){setError(humanError(cause));setData(null);}}
    finally{if(request===generation.current)setLoading(false);}
  },[base]);
  useLiveHint(useCallback(hint => {
    if (hint.organizationId === organizationId && hint.type === "tasks.changed" && hint.projectId === projectId) void refresh();
  }, [organizationId, projectId, refresh]));
  useEffect(()=>{void refresh();return()=>{generation.current++;};},[refresh]);
  useEffect(()=>{
    if(!data?.job||!["pending","leased","dispatched"].includes(data.job.state))return;
    const timer=setTimeout(()=>void refresh(),2_000);
    return()=>clearTimeout(timer);
  },[data?.job?.state,data?.job?.id,refresh]);
  async function requestRefresh(){
    if(busy)return;setBusy(true);setError("");
    try{await apiRequest(`${base}/refresh`,"POST",{});await refresh();}
    catch(cause){setError(humanError(cause));}finally{setBusy(false);}
  }
  if(loading&&!data)return <Notice>Loading analytics…</Notice>;
  if(error)return <Notice error>{error}</Notice>;
  const result=data?.result;
  return <section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8" aria-label="Project analytics">
    <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-xl font-semibold">Analytics</h2>{data?.freshness&&<p className="mt-1 text-sm text-stone-600">Snapshot {data.freshness.snapshotDate}{data.freshness.stale?" · stale":""}{data.freshness.computedAt?` · computed ${new Date(data.freshness.computedAt).toLocaleString()}`:""}</p>}</div>{(role==="owner"||role==="manager")&&<button type="button" disabled={busy} onClick={()=>void requestRefresh()} className="rounded-lg bg-teal-800 px-4 py-2 font-medium text-white disabled:opacity-60">{busy?"Requesting…":"Refresh analytics"}</button>}</div>
    {data?.job&&(data.job.state==="pending"||data.job.state==="leased"||data.job.state==="dispatched")&&<Notice>Analytics refresh is {data.job.state}.</Notice>}
    {data?.job?.state==="failed"&&<Notice error>Analytics refresh failed{data.job.errorCode?`: ${data.job.errorCode}`:""}. It can be retried by a daily or later authorized refresh.</Notice>}
    {!result&&<Notice>No completed analytics result is available yet.</Notice>}
    {result&&<div className="mt-5 grid gap-4 md:grid-cols-2">
      <article className="rounded-xl border border-stone-200 p-4"><h3 className="font-semibold">Project health</h3><p className="mt-2 text-2xl">{result.health.completionPercentage===null?"Unavailable":`${result.health.completionPercentage.toFixed(1)}%`}</p><p className="text-sm text-stone-600">{result.health.overdueIncomplete} overdue incomplete of {result.health.taskCount} tasks</p><ul className="mt-3 text-sm">{Object.entries(result.health.statusDistribution).map(([status,count])=><li key={status}>{status.replaceAll("_"," ")}: {count}</li>)}</ul></article>
      <article className="rounded-xl border border-stone-200 p-4"><h3 className="font-semibold">Workload</h3>{result.workload.byAssignee.length?<ul className="mt-2 text-sm">{result.workload.byAssignee.map(row=><li key={row.assigneeId}>{row.assigneeId}: {row.open} open · {row.overdue} overdue</li>)}</ul>:<p className="mt-2 text-sm">No assigned open tasks.</p>}<p className="mt-2 text-sm">Unassigned: {result.workload.unassigned.open} open · {result.workload.unassigned.overdue} overdue</p></article>
      <article className="rounded-xl border border-stone-200 p-4"><h3 className="font-semibold">Cycle time</h3><p className="mt-2 text-sm">Sample size: {result.cycleTime.count}</p><p>Mean: {result.cycleTime.meanSeconds===null?"Unavailable":`${Math.round(result.cycleTime.meanSeconds/86400*10)/10} days`}</p><p>Median: {result.cycleTime.medianSeconds===null?"Unavailable":`${Math.round(result.cycleTime.medianSeconds/86400*10)/10} days`}</p><p className="mt-2 text-sm text-stone-600">{result.cycleTime.missingHistoryCount} completed tasks excluded due to missing history</p></article>
      <article className="rounded-xl border border-stone-200 p-4"><h3 className="font-semibold">Delivery performance</h3><p className="mt-2">{result.delivery.completedCount} completed</p><p>{result.delivery.onTimeCount} on-time · {result.delivery.lateCount} late · {result.delivery.withoutDueDateCount} no due date</p><p className="mt-2 text-sm text-stone-600">On-time: {result.delivery.onTimeRate===null?"Unavailable":`${(result.delivery.onTimeRate*100).toFixed(1)}%`} · Late: {result.delivery.lateRate===null?"Unavailable":`${(result.delivery.lateRate*100).toFixed(1)}%`}</p></article>
    </div>}
  </section>;
}

export function OrganizationOverview({ organizationId }: { organizationId: string }) {
  const session = useWorkspaceQuerySession();
  const detail = useQuery(organizationDetails(session, organizationId));
  const projectList = useQuery(organizationProjects(session, organizationId));
  const organization = detail.data;
  const projects = projectList.data ?? [];
  if (detail.error || projectList.error) return <Notice error>{humanError(detail.error ?? projectList.error)}</Notice>;
  if (!organization) return <Notice>Loading organization…</Notice>;
  const { role } = organization.membership;
  return <div className="space-y-6"><section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8"><p className="text-sm font-medium uppercase tracking-wide text-teal-800">Organization overview</p><h1 className="mt-2 text-2xl font-semibold">{organization.name}</h1><p className="mt-2 text-stone-600">{organization.slug} · Created {date(organization.createdAt)}</p><p className="mt-4 text-sm text-stone-700">Your membership role: <strong>{role ?? "Unavailable"}</strong></p></section>
    {role === "owner" && <OwnerGettingStarted organizationId={organizationId} />}
    <section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8"><div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-xl font-semibold">Projects</h2><p className="mt-1 text-sm text-stone-600">Only projects granted to your active membership are shown.</p></div>{role === "owner" && <Link className="rounded-lg bg-teal-800 px-4 py-2 font-medium text-white" href={`/api/workspace/organizations/${organizationId}/projects/new`}>New project</Link>}</div>{projects.length ? <ul className="mt-6 grid gap-3 sm:grid-cols-2">{projects.map(p => <li key={p.id} className="rounded-xl border border-stone-200 p-4"><a className="font-semibold text-teal-900 underline-offset-4 hover:underline" href={`/api/workspace/organizations/${organizationId}/projects/${p.id}`}><span className="text-xs uppercase tracking-wide">{p.projectKey}</span><span className="mt-1 block">{p.title}</span></a><p className="mt-2 text-sm text-stone-600">Created {date(p.createdAt)}</p></li>)}</ul> : <Notice>No authorized projects are available in this organization.</Notice>}</section>
  </div>;
}

export function ProjectPage({ organizationId, projectId, role, membershipId }: {
  organizationId: string; projectId: string; role: WorkspaceRole | null; membershipId?: string;
}) {
  const base = `organizations/${organizationId}/projects/${projectId}`;
  return <ScopedProjectPage key={base} base={base} organizationId={organizationId} projectId={projectId} role={role} membershipId={membershipId} />;
}

function ScopedProjectPage({ base, organizationId, projectId, role, membershipId }: {
  base: string; organizationId: string; projectId: string; role: WorkspaceRole | null; membershipId?: string;
}) {
  useProjectWorkLive(base);
  const key = useProjectWorkKey(base);
  const projectQuery = useQuery({
    queryKey: [...key, "detail"],
    queryFn: ({ signal }) => apiRequest<{ project: Project }>(base, "GET", undefined, { signal }),
    gcTime: 0,
  });
  const project = projectQuery.data?.project;
  if (isAccessError(projectQuery.error)) return <Notice error>{humanError(projectQuery.error)}</Notice>;
  if (!project) return projectQuery.isError
    ? <div><Notice error>{humanError(projectQuery.error)}</Notice><button onClick={() => void projectQuery.refetch()}>Retry project</button></div>
    : <Notice>Loading project…</Notice>;
  return <div className="min-w-0 space-y-6">
    <a className={workLink} href={`/api/workspace/organizations/${organizationId}`}>← Back to organization</a>
    <section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8">
      <p className="text-sm font-medium uppercase tracking-wide text-teal-800">{project.projectKey}</p>
      <h1 className="mt-2 text-2xl font-semibold [overflow-wrap:anywhere]">{project.title}</h1>
    </section>
    {role === "owner" && <ProjectAccess base={base} reload={() => { void projectQuery.refetch(); }} />}
    <AnalyticsPanel organizationId={organizationId} projectId={projectId} role={role} />
    {(role === "owner" || role === "auditor") && <a className="inline-flex rounded-lg border border-stone-300 px-4 py-2 font-medium text-teal-900 hover:bg-stone-50" href={`${base}/audit`}>Project audit history</a>}
    <ProjectTasks base={base} role={role} membershipId={membershipId} />
    <WorkflowRules organizationId={organizationId} projectId={projectId} role={role} />
    <ProjectMilestones base={base} role={role} />
  </div>;
}

export function NewProjectPage({ organizationId }: { organizationId: string }) {
  const router = useRouter();
  const client = useQueryClient();
  const session = useWorkspaceQuerySession();
  const [key, setKey] = useState("");
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const { project } = await apiRequest<{ project: Project }>(`organizations/${organizationId}/projects`, "POST", { projectKey: key, title });
      void invalidateWorkspaceQueries(client, workspaceKeys.projects(session, organizationId));
      router.push(`/api/workspace/organizations/${organizationId}/projects/${project.id}`);
    } catch (error) {
      setError(humanError(error));
      setBusy(false);
    }
  }

  return <FormCard title="Create project" back={`/api/workspace/organizations/${organizationId}`} error={error}>
    <form onSubmit={submit} className="space-y-4">
      <label className="block">Project key
        <input required value={key} onChange={e => setKey(e.target.value)} maxLength={40} placeholder="OPS" className="mt-1 block w-full rounded-lg border border-stone-300 px-3 py-2"/>
      </label>
      <label className="block">Title
        <input required value={title} onChange={e => setTitle(e.target.value)} maxLength={200} className="mt-1 block w-full rounded-lg border border-stone-300 px-3 py-2"/>
      </label>
      <button disabled={busy} className="rounded-lg bg-teal-800 px-4 py-2 font-medium text-white disabled:opacity-60">{busy ? "Creating…" : "Create project"}</button>
    </form>
  </FormCard>;
}

export function NewTaskPage({ organizationId, projectId, parentId, role }: {
  organizationId: string; projectId: string; parentId?: string; role: WorkspaceRole | null;
}) {
  const base = `organizations/${organizationId}/projects/${projectId}`;
  return <ScopedNewTaskPage key={`${base}:${parentId ?? ""}`} base={base} parentId={parentId} role={role} />;
}

function ScopedNewTaskPage({ base, parentId, role }: { base: string; parentId?: string; role: WorkspaceRole | null }) {
  const router = useRouter();
  const client = useQueryClient();
  const projectKey = useProjectWorkKey(base);
  useProjectWorkLive(base);
  const allowed = canManageWork(role);
  const parent = useWorkReference<{ task: Task }>(base, "tasks", allowed ? parentId : null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState("TODO");
  const [priority, setPriority] = useState("MEDIUM");
  const [dueOn, setDueOn] = useState("");
  const [milestoneId, setMilestoneId] = useState("");
  const [assigneeId, setAssigneeId] = useState("");
  const [assigneeName, setAssigneeName] = useState("");
  const [denied, setDenied] = useState(false);
  const loseAccess = useCallback(() => setDenied(true), []);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current || !allowed || denied || (parentId && !parent.data)) return;
    if (!title.trim()) { setError("Enter a task title."); return; }
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const { task } = await apiRequest<{ task: Task }>(`${base}/tasks`, "POST", {
        title, description, status, priority, dueOn: dueOn || null, milestoneId: milestoneId || null,
        assigneeId: assigneeId || null, ...(parentId ? { parentId } : {}),
      });
      void invalidateWorkspaceQueries(client, [...projectKey, "tasks"]);
      router.push(`/api/workspace/${base}/tasks/${task.id}`);
    } catch (cause) {
      if (cause instanceof ApiError && [400, 401, 403, 404].includes(cause.status)) {
        void invalidateWorkspaceQueries(client, [...projectKey, "assignees"]);
        setError(cause.status === 400 ? "Check the task fields and choose an eligible assignee or Unassigned."
          : cause.status === 404 ? "The project, selected milestone or parent task is unavailable. Check your selections."
          : humanError(cause));
      } else setError("Could not confirm creation. Check the project before submitting again.");
      pending.current = false;
      setBusy(false);
    }
  }

  if (!allowed || denied || isAccessError(parent.error)) return <Notice error>This project is no longer available for task creation.</Notice>;
  if (parentId && !parent.data) return parent.isError
    ? <div><Notice error>Could not load the parent task.</Notice><button onClick={() => void parent.refetch()}>Retry parent task</button></div>
    : <Notice>Loading parent task…</Notice>;
  if (parent.data?.task.parentId) return <Notice error>Subtasks cannot have subtasks.</Notice>;
  const label = parentId ? "subtask" : "task";
  return <FormCard title={`Create ${label}`} back={`/api/workspace/${base}${parentId ? `/tasks/${parentId}` : ""}`} error={error}>
    {parent.data && <p className="mb-4 [overflow-wrap:anywhere]">Parent task · {parent.data.task.title}</p>}
    <form onSubmit={submit}>
      <fieldset disabled={busy} className="space-y-4">
        <label className="block">Title<input required value={title} onChange={e => setTitle(e.target.value)} maxLength={200} className={workInput} /></label>
        <label className="block">Description<textarea value={description} onChange={e => setDescription(e.target.value)}
          maxLength={10000} rows={4} className={workInput} /></label>
        <div className="grid gap-4 sm:grid-cols-2">
          <label>Status<select aria-label="Status" value={status} onChange={e => setStatus(e.target.value)} className={workInput}>
            {statuses.map(value => <option key={value}>{value}</option>)}
          </select></label>
          <label>Priority<select aria-label="Priority" value={priority} onChange={e => setPriority(e.target.value)} className={workInput}>
            {priorities.map(value => <option key={value}>{value}</option>)}
          </select></label>
          <label>Due date<input type="date" className={workInput} value={dueOn} onChange={e => setDueOn(e.target.value)} /></label>
          <MilestonePicker base={base} value={milestoneId} onChange={setMilestoneId} />
        </div>
        <AssigneePicker base={base} value={assigneeId} name={assigneeName} onDenied={loseAccess}
          onChange={(id, name) => { setAssigneeId(id); setAssigneeName(name); }} />
        <button disabled={busy} className="rounded-lg bg-teal-800 px-4 py-2 font-medium text-white disabled:opacity-60">{busy ? "Creating…" : `Create ${label}`}</button>
      </fieldset>
    </form>
  </FormCard>;
}

function FormCard({ title, back, error, children }: { title: string; back: string; error: string; children: ReactNode }) { return <div className="mx-auto max-w-2xl space-y-6"><Link className="text-sm font-medium text-teal-800 underline" href={back}>← Back</Link><section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8"><h1 className="text-2xl font-semibold">{title}</h1>{error && <div className="mt-4"><Notice error>{error}</Notice></div>}<div className="mt-6">{children}</div></section></div>; }
