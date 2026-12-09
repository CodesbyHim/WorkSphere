"use client";

import { useEffect, useState } from "react";
import { apiRequest } from "@/lib/auth-client";
import type { Milestone, Task } from "./workspace-ui";

const fields = {
  title: "Title",
  description: "Description",
  status: "Status",
  priority: "Priority",
  dueOn: "Due date",
  assigneeId: "Assignee",
  milestoneId: "Milestone",
} as const;
type Field = keyof typeof fields;
const fieldNames = Object.keys(fields) as Field[];
export type TaskValues = Record<Field, string>;
export type EditMode = "all" | "status";

const statuses = ["TODO", "IN_PROGRESS", "IN_REVIEW", "DONE", "BLOCKED"];
const priorities = ["LOW", "MEDIUM", "HIGH", "URGENT"];
const input = "mt-1 block w-full rounded-lg border border-stone-300 px-3 py-2";
export const taskAction = "rounded-lg border border-stone-300 px-4 py-2 font-medium disabled:opacity-60";

export function taskValues(task: Task): TaskValues {
  return {
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority,
    dueOn: task.dueOn?.slice(0, 10) ?? "",
    assigneeId: task.assigneeId ?? "",
    milestoneId: task.milestoneId ?? "",
  };
}

export function taskChanges(task: Task, values: TaskValues) {
  const baseline = taskValues(task);
  const normalized = { ...values, title: values.title.trim() };
  const changes: Partial<Record<Field, string | null>> = {};
  for (const field of fieldNames) {
    if (baseline[field] === normalized[field]) continue;
    const nullable = field === "dueOn" || field === "assigneeId" || field === "milestoneId";
    changes[field] = nullable && !normalized[field] ? null : normalized[field];
  }
  return changes;
}

type Option = { id: string; label: string };
type OptionPage = { data: Option[]; nextCursor: string | null };
type Grant = { memberId: string; endedAt: string | null; member: { role: string; user: { displayName: string } } };

async function readOptions(path: string, field: "milestoneId" | "assigneeId"): Promise<OptionPage> {
  if (field === "milestoneId") {
    const { data, nextCursor } = await apiRequest<{ data: Milestone[]; nextCursor: string | null }>(path);
    return { data: data.map(({ id, title }) => ({ id, label: title })), nextCursor };
  }
  const { data, nextCursor } = await apiRequest<{ data: Grant[]; nextCursor: string | null }>(path);
  return {
    data: data.filter(({ endedAt, member }) => !endedAt && member.role !== "auditor")
      .map(({ memberId, member }) => ({ id: memberId, label: member.user.displayName })),
    nextCursor,
  };
}

function TaskOptionField({ base, field, value, original, onChange }: {
  base: string; field: "milestoneId" | "assigneeId"; value: string; original: string | null; onChange: (value: string) => void;
}) {
  const [options, setOptions] = useState<Option[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [cursor, setCursor] = useState("");
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const label = fields[field];
  const knownValues = new Set(options.map(({ id }) => id));
  const missingValues = [...new Set([value, original])].filter((id): id is string => !!id && !knownValues.has(id));

  useEffect(() => {
    let current = true;
    const query = new URLSearchParams({ limit: "100" });
    if (cursor) query.set("cursor", cursor);
    const resource = field === "milestoneId" ? "milestones" : "grants";
    readOptions(`${base}/${resource}?${query}`, field).then(({ data, nextCursor }) => {
      if (!current) return;
      setOptions((previous) => cursor ? [...previous, ...data.filter(({ id }) => !previous.some((option) => option.id === id))] : data);
      setNext(nextCursor);
    }).catch(() => { if (current) setFailed(true); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [base, field, cursor, retry]);

  return <div>
    <label>{label}<select className={input} value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="">{field === "assigneeId" ? "Unassigned" : "No milestone"}</option>
      {missingValues.map((id) => <option key={id} value={id}>{id}</option>)}
      {options.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    </select></label>
    {loading && <p role="status">Loading {label.toLowerCase()} choices…</p>}
    {failed && <p role="status">Could not load {label.toLowerCase()} choices.</p>}
    {!loading && (failed || next) && <button type="button" className={`mt-2 ${taskAction}`} onClick={() => {
      setLoading(true);
      setFailed(false);
      if (failed) setRetry((count) => count + 1);
      else if (next) setCursor(next);
    }}>{failed ? `Retry ${label.toLowerCase()} choices` : `Load more ${field === "assigneeId" ? "assignees" : "milestones"}`}</button>}
  </div>;
}

export function TaskEditFields({ values, baseline, onChange, base, mode, owner }: {
  values: TaskValues; baseline: Task; onChange: (values: TaskValues) => void; base: string; mode: EditMode; owner: boolean;
}) {
  const set = (field: Field, value: string) => onChange({ ...values, [field]: value });
  const select = (field: "status" | "priority", options: string[]) => <label className="block">{fields[field]}
    <select className={input} value={values[field]} onChange={(event) => set(field, event.target.value)}>
      {options.map((option) => <option key={option} value={option}>{option.replaceAll("_", " ")}</option>)}
    </select>
  </label>;
  if (mode === "status") return select("status", statuses);

  return <>
    <label className="block">Title<input className={input} required maxLength={200} value={values.title}
      onChange={(event) => set("title", event.target.value)} /></label>
    <label className="block">Description<textarea className={input} maxLength={10000} rows={4}
      value={values.description} onChange={(event) => set("description", event.target.value)} /></label>
    <div className="grid gap-4 sm:grid-cols-2">
      {select("status", statuses)}
      {select("priority", priorities)}
      <label>Due date<input className={input} type="date" value={values.dueOn}
        onChange={(event) => set("dueOn", event.target.value)} /></label>
      <TaskOptionField base={base} field="milestoneId" value={values.milestoneId} original={baseline.milestoneId}
        onChange={(value) => set("milestoneId", value)} />
    </div>
    {owner ? <TaskOptionField base={base} field="assigneeId" value={values.assigneeId} original={baseline.assigneeId}
      onChange={(value) => set("assigneeId", value)} /> : <div>
      <label className="block">Assignee membership ID<input className={input} value={values.assigneeId}
        spellCheck={false} aria-describedby="assignee-help" onChange={(event) => set("assigneeId", event.target.value)} /></label>
        <span id="assignee-help" className="text-sm text-stone-600">Enter an eligible project member’s organization membership ID, or leave it blank to unassign.</span>
    </div>}
  </>;
}

function display(value: string) {
  return value || "Empty";
}

export function ConflictReview({ baseline, local, latest, mode, onReconcile, onDiscard, busy }: {
  baseline: Task; local: TaskValues; latest: Task | null; mode: EditMode | null;
  onReconcile: (baseline: Task, values: TaskValues) => void; onDiscard: () => void; busy: boolean;
}) {
  const [choices, setChoices] = useState<Partial<Record<Field, "local" | "latest">>>({});
  const original = taskValues(baseline);
  const saved = latest && taskValues(latest);
  const rows = saved ? fieldNames.map((field) => {
    const localChanged = local[field] !== original[field];
    const remoteChanged = saved[field] !== original[field];
    const differs = localChanged && remoteChanged && local[field] !== saved[field];
    const canKeep = mode === "all" || (mode === "status" && field === "status");
    const choice = canKeep ? choices[field] ?? (differs ? undefined : localChanged && !remoteChanged ? "local" : "latest") : "latest";
    return { field, localChanged, remoteChanged, differs, canKeep, choice };
  }).filter(({ localChanged, remoteChanged }) => localChanged || remoteChanged) : [];

  return <>
    <details>
      <summary className="cursor-pointer font-medium">Review local draft</summary>
      <dl className="mt-2 grid gap-3 sm:grid-cols-2">
        {fieldNames.map((field) => <div key={field}><dt className="font-medium">{fields[field]}</dt>
          <dd className="whitespace-pre-wrap break-all">{display(local[field])}</dd></div>)}
      </dl>
    </details>
    {latest && saved && <>
      <p>Compare original version {baseline.version} with latest saved version {latest.version}.</p>
      {rows.length === 0 && <p>The editable values are identical.</p>}
      {rows.map(({ field, localChanged, remoteChanged, differs, canKeep, choice }) => <div key={field} className="rounded-lg border border-stone-200 p-4">
        <h3 className="font-semibold">{fields[field]}</h3>
        <p className="text-sm text-stone-600">{localChanged && remoteChanged ? "Changed by both editors" : localChanged ? "Changed in your draft" : "Changed in the latest saved task"}</p>
        <dl className="my-2 grid gap-3 sm:grid-cols-3">
          <div><dt>Original</dt><dd className="whitespace-pre-wrap break-all">{display(original[field])}</dd></div>
          <div><dt>Your draft</dt><dd className="whitespace-pre-wrap break-all">{display(local[field])}</dd></div>
          <div><dt>Latest saved</dt><dd className="whitespace-pre-wrap break-all">{display(saved[field])}</dd></div>
        </dl>
        {localChanged && canKeep && (differs || !remoteChanged) && <label className="block">Value for {fields[field]}
          <select className={input} value={choice ?? ""} onChange={(event) => {
            const value = event.target.value;
            setChoices({ ...choices, [field]: value === "local" || value === "latest" ? value : undefined });
          }}>
            {differs && <option value="">Choose a value</option>}
            <option value="local">Keep my draft</option>
            <option value="latest">Use latest saved</option>
          </select>
        </label>}
      </div>)}
      {!mode && <p>Your current access permits viewing this task. You can review or discard your draft.</p>}
      {mode && <button type="button" className={taskAction} disabled={busy || rows.some(({ choice }) => !choice)}
        onClick={() => {
          const reconciled = { ...saved };
          for (const { field, choice } of rows) {
            if (choice === "local") reconciled[field] = local[field];
          }
          onReconcile(latest, reconciled);
        }}>Apply choices to draft</button>}
    </>}
    <button type="button" className={taskAction} onClick={onDiscard} disabled={busy}>
      {latest ? "Accept latest and discard draft" : "Discard draft"}
    </button>
  </>;
}
