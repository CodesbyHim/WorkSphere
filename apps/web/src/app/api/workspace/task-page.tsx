"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, apiRequest } from "@/lib/auth-client";
import type { OrganizationAccess } from "./workspace-context";
import { Notice, type Task } from "./workspace-ui";
import { TaskActivity } from "./task-activity";
import { ConflictReview, TaskEditFields, taskAction, taskChanges, taskValues, type TaskValues } from "./task-edit-fields";
import { useLiveHint } from "./live-events";
import { WorkTaskList, workLink } from "./project-task-collections";
import { useProjectWorkKey, useProjectWorkLive, useWorkReference, type Milestone } from "./project-work-queries";
import { reconcileWorkspaceQueries, isAccessError } from "./workspace-query";
import { TaskComments } from "./task-comments";
import { TaskAttachments } from "./task-attachments";

type Membership = OrganizationAccess["membership"];
type Draft = { baseline: Task; values: TaskValues };
type Review = { kind: "conflict"; latest: Task | null } | { kind: "access"; cause: ApiError };

const accessError = "This task is no longer available to you.";
const unavailable = "Could not load the task. Try again.";
const panel = "space-y-4 rounded-2xl border border-stone-200 bg-white p-6 sm:p-8";

function editMode(membership: Membership, task: Task) {
  if (membership?.role === "owner" || membership?.role === "manager") return "all";
  if (membership?.role === "member" && membership.id === task.assigneeId) return "status";
  return null;
}

export function TaskPage({ organizationId, projectId, taskId, membership }: {
  organizationId: string; projectId: string; taskId: string; membership: Membership;
}) {
  const base = `organizations/${organizationId}/projects/${projectId}`;
  const path = `${base}/tasks/${taskId}`;
  return <ScopedTaskPage key={path} organizationId={organizationId} projectId={projectId} taskId={taskId} base={base} path={path} membership={membership} />;
}

function ScopedTaskPage({ organizationId, projectId, taskId, base, path, membership }: { organizationId: string; projectId: string; taskId: string; base: string; path: string; membership: Membership }) {
  const client = useQueryClient();
  const projectKey = useProjectWorkKey(base);
  useProjectWorkLive(base);
  const [task, setTask] = useState<Task | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(false);
  const [busy, setBusy] = useState(false);
  const [writeDenied, setWriteDenied] = useState(false);
  const [ended, setEnded] = useState(false);
  const active = useRef(false);
  const pending = useRef(false);
  const [revision, setRevision] = useState(0);
  const [remoteVersion, setRemoteVersion] = useState<number | null>(null);
  const draftRef = useRef<Draft | null>(null);
  const taskRef = useRef<Task | null>(null);

  const changes = draft ? taskChanges(draft.baseline, draft.values) : {};
  const dirty = draft !== null && (review !== null || Object.keys(changes).length > 0 ||
    draft.values.title !== draft.baseline.title);
  const mode = task && !writeDenied ? editMode(membership, task) : null;
  draftRef.current = draft;
  taskRef.current = task;
  useLiveHint(useCallback(hint => {
    if (hint.organizationId === organizationId && (hint.type === "reconcile" || hint.type === "access.changed" ||
      hint.type === "tasks.changed" && hint.projectId === projectId && hint.taskId === taskId)) setRevision(value => value + 1);
  }, [organizationId, projectId, taskId]));

  useEffect(() => {
    const controller = new AbortController();
    active.current = true;
    apiRequest<{ task: Task }>(path, "GET", undefined, { signal: controller.signal }).then(({ task }) => {
      if (!controller.signal.aborted && active.current) setTask(old => old ?? task);
    }).catch((cause) => {
      if (!controller.signal.aborted && active.current) setError(cause instanceof ApiError && [401, 403, 404].includes(cause.status) ? accessError : unavailable);
    });
    function leave() {
      active.current = false;
      setTask(null);
      setDraft(null);
      setReview(null);
      setEnded(true);
    }
    window.addEventListener("worksphere-session-ended", leave, true);
    return () => {
      controller.abort();
      active.current = false;
      window.removeEventListener("worksphere-session-ended", leave, true);
    };
  }, [path]);

  useEffect(() => {
    if (!revision || !active.current) return;
    const controller = new AbortController();
    apiRequest<{ task: Task }>(path, "GET", undefined, { signal: controller.signal }).then(({ task: latest }) => {
      if (controller.signal.aborted || !active.current) return;
      setTask(old => old && old.version > latest.version ? old : latest);
      const currentDraft = draftRef.current;
      if (currentDraft && latest.version > currentDraft.baseline.version) {
        if (Object.keys(taskChanges(currentDraft.baseline, currentDraft.values)).length || currentDraft.values.title !== currentDraft.baseline.title || pending.current) {
          setRemoteVersion(latest.version);
        } else if (!pending.current) { setDraft({ baseline: latest, values: taskValues(latest) }); setRemoteVersion(null); }
      }
    }).catch(cause => {
      if (controller.signal.aborted || !active.current) return;
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
        active.current = false;
        setTask(null); setDraft(null); setReview(null); setWriteDenied(true); setError(accessError);
      }
    });
    return () => controller.abort();
  }, [revision, path]);

  useEffect(() => {
    if (!dirty) return;
    function warn(event: BeforeUnloadEvent) {
      if (!active.current) return;
      event.preventDefault();
      event.returnValue = true;
    }
    function switchOrganization(event: Event) {
      if (!window.confirm("Leave this page and discard your unsaved task changes?")) {
        event.preventDefault();
        return;
      }
      active.current = false;
      setTask(null);
      setDraft(null);
      setReview(null);
      setEnded(true);
    }
    window.addEventListener("beforeunload", warn);
    window.addEventListener("worksphere-organization-changing", switchOrganization);
    return () => {
      window.removeEventListener("beforeunload", warn);
      window.removeEventListener("worksphere-organization-changing", switchOrganization);
    };
  }, [dirty]);

  async function readLatest(check: Review, baseline: Task) {
    setReview(check);
    setError("");
    try {
      const { task: latest } = await apiRequest<{ task: Task }>(path);
      if (!active.current) return;
      setTask(latest);
      if (check.kind === "access" && check.cause.status === 403 && check.cause.code !== "REQUEST_REJECTED") {
        setWriteDenied(true);
        setDraft(null);
        setReview(null);
        setError("You no longer have permission to edit this task.");
      } else if (check.kind === "conflict" || latest.version !== baseline.version) {
        setReview({ kind: "conflict", latest });
      } else {
        setReview(null);
        setError(check.cause.status === 404
          ? "The selected milestone is unavailable. Choose another milestone and try again."
          : "Your save was rejected. Check your session and submit again when ready.");
      }
    } catch (cause) {
      if (!active.current) return;
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
        setTask(null);
        setDraft(null);
        setReview(null);
        setError(accessError);
      } else {
        setError("Could not load the latest task. Your draft is still available.");
      }
    }
  }

  async function retryReview() {
    if (!draft || !review || pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      await readLatest(review, draft.baseline);
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || review || pending.current || !mode || !Object.keys(changes).length) return;
    if (mode === "status" && Object.keys(changes).some((field) => field !== "status")) return;
    if (!draft.values.title.trim()) {
      setError("Enter a task title.");
      return;
    }

    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const { task: saved } = await apiRequest<{ task: Task }>(path, "PATCH", {
        expectedVersion: draft.baseline.version,
        ...changes,
      });
      if (!active.current) return;
      setTask(old => old && old.version > saved.version ? old : saved);
      setDraft(null);
      setRemoteVersion(null);
      setSuccess(true);
      void reconcileWorkspaceQueries(client, [...projectKey, "tasks"]);
    } catch (cause) {
      if (!active.current) return;
      if (cause instanceof ApiError && cause.status === 409 && cause.code === "CONFLICT") {
        await readLatest({ kind: "conflict", latest: null }, draft.baseline);
      } else if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
        await readLatest({ kind: "access", cause }, draft.baseline);
      } else if (cause instanceof ApiError && cause.status === 400) {
        setError("The task changes were rejected. Check the fields and confirm the assignee is eligible before reopening or reassigning a task.");
      } else if (cause instanceof ApiError && cause.status === 409) {
        setError("The server rejected this change. Your draft is still available.");
      } else {
        setError("Could not confirm the save. Your draft is still available. If an update was accepted, your next save will require review.");
      }
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  }

  function discard() {
    if (dirty && !window.confirm("Discard your unsaved task changes?")) return;
    setDraft(null);
    setReview(null);
    setError("");
  }

  if (ended) return null;
  if (!task && error) return <Notice error>{error}</Notice>;
  if (review?.kind === "access") return <section className={panel}>
    {error && <Notice error>{error}</Notice>}
    {busy ? <Notice>Checking task access…</Notice> :
      <button className={taskAction} onClick={retryReview}>Retry loading latest task</button>}
  </section>;
  if (!task) return <Notice>Loading task…</Notice>;

  return <div className="workspace-page-stack">
    <a className="text-sm font-medium text-teal-800 underline" href={`/api/workspace/${base}`}>← Back to project</a>
    <section className={panel}>
      <h1 className="text-2xl font-semibold [overflow-wrap:anywhere]">{task.title}</h1>
      <p className="whitespace-pre-wrap text-stone-700 [overflow-wrap:anywhere]">{task.description || "No description provided."}</p>
      <dl className="grid grid-cols-2 gap-4 border-y border-stone-200 py-4 text-sm [overflow-wrap:anywhere] sm:grid-cols-3 [&_dt]:font-semibold [&_dd]:mt-0.5">
        <div><dt>Status</dt><dd>{task.status}</dd></div>
        <div><dt>Priority</dt><dd>{task.priority}</dd></div>
        <div><dt>Version</dt><dd>{task.version}</dd></div>
        <div><dt>Due date</dt><dd>{task.dueOn?.slice(0, 10) ?? "No due date"}</dd></div>
        <div><dt>Assignee</dt><dd>{task.assigneeId ? task.assignee?.member.user.displayName ?? "Existing assignment" : "Unassigned"}</dd></div>
        <TaskReferences base={base} task={task} />
      </dl>
      {success && <Notice>Task saved.</Notice>}
      {remoteVersion !== null && draft && <Notice error>A newer task version ({remoteVersion}) is available. Your draft still uses version {draft.baseline.version}; saving it may require conflict review.</Notice>}
      {error && <Notice error>{error}</Notice>}
      {!draft && mode && <button className={taskAction} onClick={() => {
        setDraft({ baseline: task, values: taskValues(task) });
        setError("");
        setSuccess(false);
      }}>Edit task</button>}
    </section>

    {draft && review?.kind === "conflict" && <section className={panel} aria-labelledby="conflict-title">
      <h2 id="conflict-title" className="text-xl font-semibold">Review a newer task version</h2>
      <Notice error>Another update was accepted before this save. Your draft has been preserved.</Notice>
      <ConflictReview baseline={draft.baseline} local={draft.values} latest={review.latest}
        mode={mode} onDiscard={discard} busy={busy}
        onReconcile={(latest, values) => {
          setDraft({ baseline: latest, values });
          setReview(null);
          setError("");
        }} />
      {!review.latest && (busy ? <Notice>Loading latest task…</Notice> :
        <button className={taskAction} onClick={retryReview}>Retry loading latest task</button>)}
    </section>}

    {draft && !review && mode && <section className={panel} aria-labelledby="edit-title">
      <h2 id="edit-title" className="text-xl font-semibold">Edit task</h2>
      <p className="text-sm text-stone-600">Based on version {draft.baseline.version}{dirty ? " · Unsaved changes" : ""}</p>
      <form aria-labelledby="edit-title" className="space-y-4" onSubmit={save}>
        <fieldset disabled={busy} className="space-y-4">
          <TaskEditFields values={draft.values} onChange={(values) => setDraft({ ...draft, values })}
            base={base} mode={mode} />
          <div className="flex flex-wrap gap-3">
            <button className={taskAction} disabled={!Object.keys(changes).length}>{busy ? "Saving…" : "Save changes"}</button>
            <button className={taskAction} type="button" onClick={discard}>Cancel editing</button>
          </div>
        </fieldset>
      </form>
    </section>}
    {!task.parentId && <WorkTaskList base={base} filters={{ parentId: task.id }} title="Subtasks" label="subtasks"
      empty="No subtasks yet." action={mode === "all" &&
        <a className={workLink} href={`/api/workspace/${path}/subtasks/new`}>New subtask</a>} />}
    <TaskComments organizationId={organizationId} projectId={projectId} taskId={taskId} membership={membership} />
    <TaskAttachments base={base} taskId={taskId} membership={membership} />
    <TaskActivity key={`${path}:${task.version}`} path={path} />
  </div>;
}

function TaskReferences({ base, task }: { base: string; task: Task }) {
  const parent = useWorkReference<{ task: Task }>(base, "tasks", task.parentId);
  const milestone = useWorkReference<{ milestone: Milestone }>(base, "milestones", task.milestoneId);
  return <>
    {task.parentId && <div><dt>Parent task</dt><dd>{parent.data?.task ? <a className={workLink}
      href={`/api/workspace/${base}/tasks/${task.parentId}`}>{parent.data.task.title}</a>
      : parent.isPending ? "Loading parent task…" : "Parent task unavailable"}
      {parent.isError && !isAccessError(parent.error) && <button className={workLink} onClick={() => void parent.refetch()}>Retry parent task</button>}
    </dd></div>}
    <div><dt>Milestone</dt><dd>{milestone.data?.milestone ? <a className={workLink}
      href={`/api/workspace/${base}/milestones/${task.milestoneId}`}>{milestone.data.milestone.title}</a>
      : !task.milestoneId ? "None" : milestone.isPending ? "Loading milestone…" : "Milestone unavailable"}
    </dd></div>
  </>;
}
