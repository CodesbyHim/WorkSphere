"use client";

import { useState } from "react";
import { MilestonePicker, workInput } from "./project-task-collections";
import { AssigneePicker } from "./project-people";
import { priorities, statuses, type Task } from "./project-work-queries";
import { workLabel } from "./workspace-primitives";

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
export type TaskValues = Record<Field, string> & { assigneeName: string };
export type EditMode = "all" | "status";

const input = workInput;
export const taskAction = "workspace-header-button disabled:opacity-60";

export function taskValues(task: Task): TaskValues {
  return {
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority,
    dueOn: task.dueOn?.slice(0, 10) ?? "",
    assigneeName: task.assignee?.member.user.displayName ?? "",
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

export function TaskEditFields({ values, onChange, base, mode }: {
  values: TaskValues; onChange: (values: TaskValues) => void; base: string; mode: EditMode;
}) {
  const set = (field: Field, value: string) => onChange({ ...values, [field]: value });
  const select = (field: "status" | "priority", options: string[]) => <label className="block">{fields[field]}
    <select aria-label={fields[field]} className={input} value={values[field]} onChange={(event) => set(field, event.target.value)}>
      {options.map((option) => <option key={option} value={option}>{workLabel(option)}</option>)}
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
      <MilestonePicker base={base} value={values.milestoneId}
        onChange={(value) => set("milestoneId", value)} />
    </div>
    <AssigneePicker base={base} value={values.assigneeId} name={values.assigneeName}
      onChange={(assigneeId, assigneeName) => onChange({ ...values, assigneeId, assigneeName })} />
  </>;
}

function display(values: TaskValues, field: Field) {
  if (field === "assigneeId") return values.assigneeId ? values.assigneeName || "Existing assignment" : "Unassigned";
  if (field === "status" || field === "priority") return workLabel(values[field]);
  return values[field] || "Empty";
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
          <dd className="whitespace-pre-wrap break-all">{display(local, field)}</dd></div>)}
      </dl>
    </details>
    {latest && saved && <>
      <p>Compare original version {baseline.version} with latest saved version {latest.version}.</p>
      {rows.length === 0 && <p>The editable values are identical.</p>}
      {rows.map(({ field, localChanged, remoteChanged, differs, canKeep, choice }) => <div key={field} className="rounded-lg border border-stone-200 p-4">
        <h3 className="font-semibold">{fields[field]}</h3>
        <p className="text-sm text-stone-600">{localChanged && remoteChanged ? "Changed by both editors" : localChanged ? "Changed in your draft" : "Changed in the latest saved task"}</p>
        <dl className="my-2 grid gap-3 sm:grid-cols-3">
          <div><dt>Original</dt><dd className="whitespace-pre-wrap break-all">{display(original, field)}</dd></div>
          <div><dt>Your draft</dt><dd className="whitespace-pre-wrap break-all">{display(local, field)}</dd></div>
          <div><dt>Latest saved</dt><dd className="whitespace-pre-wrap break-all">{display(saved, field)}</dd></div>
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
            if (choice === "local") {
              reconciled[field] = local[field];
              if (field === "assigneeId") reconciled.assigneeName = local.assigneeName;
            }
          }
          onReconcile(latest, reconciled);
        }}>Apply choices to draft</button>}
    </>}
    <button type="button" className={taskAction} onClick={onDiscard} disabled={busy}>
      {latest ? "Accept latest and discard draft" : "Discard draft"}
    </button>
  </>;
}
