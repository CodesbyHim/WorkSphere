"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { apiRequest, ApiError } from "@/lib/auth-client";
import type { Project, WorkspaceRole } from "./workspace-context";
import { useLiveHint } from "./live-events";
import { ProjectAccess } from "./project-access";
import { AssigneePicker } from "./project-people";
import { WorkflowRules } from "./workflow-rules";
import { organizationDetails, organizationProjects } from "./organization-queries";
import { invalidateWorkspaceQueries, useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";

export type Milestone = { id: string; title: string; dueOn: string | null };
export type Task = { id: string; title: string; description: string; status: string; priority: string; version: number; dueOn: string | null; milestoneId: string | null; assigneeId: string | null; assignee?: { member: { user: { displayName: string } } } | null; createdAt: string; updatedAt: string };
const humanError = (error: unknown) => error instanceof ApiError && error.status === 403 ? "You do not have permission to perform this action." : error instanceof ApiError && error.status === 404 ? "This resource is not available to you." : "Something went wrong. Please try again.";
const date = (value: string | null) => value ? new Date(value).toLocaleDateString() : "No due date";

export function Notice({ children, error = false }: { children: ReactNode; error?: boolean }) { return <p role={error ? "alert" : "status"} className={error ? "rounded-lg bg-red-50 p-4 text-red-800" : "rounded-lg bg-stone-50 p-4 text-stone-700"}>{children}</p>; }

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
    <section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8"><div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-xl font-semibold">Projects</h2><p className="mt-1 text-sm text-stone-600">Only projects granted to your active membership are shown.</p></div>{role === "owner" && <Link className="rounded-lg bg-teal-800 px-4 py-2 font-medium text-white" href={`/api/workspace/organizations/${organizationId}/projects/new`}>New project</Link>}</div>{projects.length ? <ul className="mt-6 grid gap-3 sm:grid-cols-2">{projects.map(p => <li key={p.id} className="rounded-xl border border-stone-200 p-4"><a className="font-semibold text-teal-900 underline-offset-4 hover:underline" href={`/api/workspace/organizations/${organizationId}/projects/${p.id}`}><span className="text-xs uppercase tracking-wide">{p.projectKey}</span><span className="mt-1 block">{p.title}</span></a><p className="mt-2 text-sm text-stone-600">Created {date(p.createdAt)}</p></li>)}</ul> : <Notice>No authorized projects are available in this organization.</Notice>}</section>
  </div>;
}

export function ProjectPage({ organizationId, projectId, role }: { organizationId: string; projectId: string; role: WorkspaceRole | null }) {
  const [project, setProject] = useState<Project | null>(null); const [milestones, setMilestones] = useState<Milestone[]>([]); const [tasks, setTasks] = useState<Task[]>([]); const [error, setError] = useState(""); const [title, setTitle] = useState(""); const [dueOn, setDueOn] = useState(""); const [busy, setBusy] = useState(false); const [status, setStatus] = useState(""); const [priority, setPriority] = useState("");
  const base = `organizations/${organizationId}/projects/${projectId}`;
  const [revision, setRevision] = useState(0);
  const dataGeneration = useRef(0);
  useLiveHint(useCallback(hint => { if (hint.organizationId === organizationId && (hint.type === "reconcile" || hint.type === "access.changed" || hint.type === "tasks.changed" && hint.projectId === projectId)) setRevision(value => value + 1); }, [organizationId, projectId]));
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const request = ++dataGeneration.current;
    setError("");
    const query = new URLSearchParams({ limit: "20", ...(status ? { status } : {}), ...(priority ? { priority } : {}) });
    Promise.all([
      apiRequest<{ project: Project }>(base, "GET", undefined, { signal }),
      apiRequest<{ data: Milestone[] }>(`${base}/milestones?limit=100`, "GET", undefined, { signal }),
      apiRequest<{ data: Task[] }>(`${base}/tasks?${query}`, "GET", undefined, { signal }),
    ]).then(([p, m, t]) => {
      if (signal.aborted || request !== dataGeneration.current) return;
      setProject(p.project);
      setMilestones(m.data);
      setTasks(t.data);
    }).catch(error => {
      if (signal.aborted) return;
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        controller.abort();
        setProject(null);
        setTasks([]);
        setMilestones([]);
      } else if (request !== dataGeneration.current) return;
      setError(humanError(error));
    });
    return () => controller.abort();
  }, [base, priority, status, revision]);
  async function createMilestone(e: FormEvent) { e.preventDefault(); if (!title.trim() || busy) return; setBusy(true); try { const r = await apiRequest<{ milestone: Milestone }>(`${base}/milestones`, "POST", { title, dueOn: dueOn || null }); dataGeneration.current++; setMilestones(v => [...v, r.milestone]); setTitle(""); setDueOn(""); } catch (e) { setError(humanError(e)); } finally { setBusy(false); } }
  if (error) return <Notice error>{error}</Notice>; if (!project) return <Notice>Loading project…</Notice>;
  return <div className="space-y-6"><a className="text-sm font-medium text-teal-800 underline" href={`/api/workspace/organizations/${organizationId}`}>← Back to organization</a><section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8"><p className="text-sm font-medium uppercase tracking-wide text-teal-800">{project.projectKey}</p><h1 className="mt-2 text-2xl font-semibold">{project.title}</h1><p className="mt-2 text-stone-600">Project access is determined by the backend grant for your active organization membership.</p></section>
    {role === "owner" && <ProjectAccess key={base} base={base} reload={() => setRevision(v => v + 1)} />}
    <AnalyticsPanel organizationId={organizationId} projectId={projectId} role={role} />
    <section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8"><div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-xl font-semibold">Tasks <span className="text-sm font-normal text-stone-500">({tasks.length})</span></h2>{(role === "owner" || role === "manager") && <Link className="rounded-lg bg-teal-800 px-4 py-2 font-medium text-white" href={`/api/workspace/organizations/${organizationId}/projects/${projectId}/tasks/new`}>New task</Link>}</div><div className="mt-4 flex flex-wrap gap-3"><label className="text-sm">Status<select aria-label="Filter tasks by status" value={status} onChange={e => setStatus(e.target.value)} className="ml-2 rounded-lg border border-stone-300 px-2 py-1"><option value="">All statuses</option><option>TODO</option><option>IN_PROGRESS</option><option>IN_REVIEW</option><option>DONE</option><option>BLOCKED</option></select></label><label className="text-sm">Priority<select aria-label="Filter tasks by priority" value={priority} onChange={e => setPriority(e.target.value)} className="ml-2 rounded-lg border border-stone-300 px-2 py-1"><option value="">All priorities</option><option>LOW</option><option>MEDIUM</option><option>HIGH</option><option>URGENT</option></select></label></div>{tasks.length ? <ul className="mt-5 divide-y divide-stone-200">{tasks.map(t => <li key={t.id} className="py-4"><a className="font-medium text-teal-900 underline-offset-4 hover:underline" href={`/api/workspace/${base}/tasks/${t.id}`}>{t.title}</a><p className="mt-1 text-sm text-stone-600">{t.status.replaceAll("_", " ")} · {t.priority} · v{t.version} · {date(t.dueOn)}</p></li>)}</ul> : <Notice>No tasks match the current filters.</Notice>}</section>
    <WorkflowRules organizationId={organizationId} projectId={projectId} role={role} />
    <section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8"><h2 className="text-xl font-semibold">Milestones</h2>{milestones.length ? <ul className="mt-4 grid gap-3 sm:grid-cols-2">{milestones.map(m => <li key={m.id} className="rounded-lg border border-stone-200 p-3"><p className="font-medium">{m.title}</p><p className="text-sm text-stone-600">{date(m.dueOn)}</p></li>)}</ul> : <Notice>No milestones yet.</Notice>}{(role === "owner" || role === "manager") && <form onSubmit={createMilestone} className="mt-5 flex flex-wrap gap-3"><label className="sr-only" htmlFor="milestone-title">Milestone title</label><input id="milestone-title" value={title} onChange={e => setTitle(e.target.value)} required maxLength={200} placeholder="Milestone title" className="rounded-lg border border-stone-300 px-3 py-2"/><label className="sr-only" htmlFor="milestone-date">Due date</label><input id="milestone-date" type="date" value={dueOn} onChange={e => setDueOn(e.target.value)} className="rounded-lg border border-stone-300 px-3 py-2"/><button disabled={busy} className="rounded-lg bg-stone-900 px-4 py-2 font-medium text-white disabled:opacity-60">{busy ? "Adding…" : "Add milestone"}</button></form>}</section>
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

export function NewTaskPage({ organizationId, projectId }: { organizationId: string; projectId: string }) {
  const router = useRouter();
  const client = useQueryClient();
  const session = useWorkspaceQuerySession();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState("TODO");
  const [priority, setPriority] = useState("MEDIUM");
  const [milestoneId, setMilestoneId] = useState("");
  const [assigneeId, setAssigneeId] = useState("");
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [assigneeName, setAssigneeName] = useState("");
  const [denied, setDenied] = useState(false);
  const loseAccess = useCallback(() => setDenied(true), []);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const base = `organizations/${organizationId}/projects/${projectId}`;

  useEffect(() => {
    if (denied) return;
    const controller = new AbortController();
    apiRequest<{ data: Milestone[] }>(`${base}/milestones?limit=100`, "GET", undefined, { signal: controller.signal })
      .then(r => { if (!controller.signal.aborted) setMilestones(r.data); })
      .catch(error => { if (error instanceof ApiError && [401, 403, 404].includes(error.status)) loseAccess(); });
    return () => controller.abort();
  }, [base, denied, loseAccess]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const { task } = await apiRequest<{ task: Task }>(`${base}/tasks`, "POST", {
        title, description, status, priority, milestoneId: milestoneId || null, assigneeId: assigneeId || null,
      });
      router.push(`/api/workspace/${base}/tasks/${task.id}`);
    } catch (error) {
      // A failed POST can follow a same-user refresh or a missing milestone.
      // Recheck writer access via a safe read, without replaying the submission.
      if (error instanceof ApiError && [400, 401, 403, 404].includes(error.status)) {
        void invalidateWorkspaceQueries(client, workspaceKeys.projectPeople(session, organizationId, projectId, "assignees"));
      }
      setError(error instanceof ApiError && error.status === 400
        ? "Check the task fields and choose an eligible assignee or Unassigned." : humanError(error));
      setBusy(false);
    }
  }

  if (denied) return <Notice error>This project is no longer available for task creation.</Notice>;
  return <FormCard title="Create task" back={`/api/workspace/${base}`} error={error}>
    <form onSubmit={submit} className="space-y-4">
      <label className="block">Title
        <input required value={title} onChange={e => setTitle(e.target.value)} maxLength={200} className="mt-1 block w-full rounded-lg border border-stone-300 px-3 py-2"/>
      </label>
      <label className="block">Description
        <textarea value={description} onChange={e => setDescription(e.target.value)} maxLength={10000} rows={4} className="mt-1 block w-full rounded-lg border border-stone-300 px-3 py-2"/>
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label>Status
          <select value={status} onChange={e => setStatus(e.target.value)} className="mt-1 block w-full rounded-lg border border-stone-300 px-3 py-2">
            <option>TODO</option><option>IN_PROGRESS</option><option>IN_REVIEW</option><option>DONE</option><option>BLOCKED</option>
          </select>
        </label>
        <label>Priority
          <select value={priority} onChange={e => setPriority(e.target.value)} className="mt-1 block w-full rounded-lg border border-stone-300 px-3 py-2">
            <option>LOW</option><option>MEDIUM</option><option>HIGH</option><option>URGENT</option>
          </select>
        </label>
      </div>
      <label className="block">Milestone
        <select value={milestoneId} onChange={e => setMilestoneId(e.target.value)} className="mt-1 block w-full rounded-lg border border-stone-300 px-3 py-2"><option value="">No milestone</option>{milestones.map(m => <option key={m.id} value={m.id}>{m.title}</option>)}</select>
      </label>
      <AssigneePicker base={base} value={assigneeId} name={assigneeName} onDenied={loseAccess}
        onChange={(id, name) => { setAssigneeId(id); setAssigneeName(name); }} />
      <button disabled={busy} className="rounded-lg bg-teal-800 px-4 py-2 font-medium text-white disabled:opacity-60">{busy ? "Creating…" : "Create task"}</button>
    </form>
  </FormCard>;
}

function FormCard({ title, back, error, children }: { title: string; back: string; error: string; children: ReactNode }) { return <div className="mx-auto max-w-2xl space-y-6"><Link className="text-sm font-medium text-teal-800 underline" href={back}>← Back</Link><section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8"><h1 className="text-2xl font-semibold">{title}</h1>{error && <div className="mt-4"><Notice error>{error}</Notice></div>}<div className="mt-6">{children}</div></section></div>; }
