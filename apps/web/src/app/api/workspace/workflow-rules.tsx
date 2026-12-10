"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { apiRequest, ApiError } from "@/lib/auth-client";
import { Notice } from "./workspace-ui";
import type { WorkspaceRole } from "./workspace-context";

const statuses = ["TODO", "IN_PROGRESS", "IN_REVIEW", "DONE", "BLOCKED"] as const;
type Status = typeof statuses[number];
type Rule = { id: string; projectId: string; fromStatus: Status; toStatus: Status; recipientPolicy: "assignee"; enabled: boolean; createdAt: string; updatedAt: string };
const label = (status: string) => status.replaceAll("_", " ");
const action = "rounded-lg bg-teal-800 px-4 py-2 font-medium text-white disabled:opacity-50";

export function WorkflowRules({ organizationId, projectId, role }: { organizationId: string; projectId: string; role: WorkspaceRole | null }) {
  const base = `organizations/${organizationId}/projects/${projectId}/workflow-rules`;
  const canWrite = role === "owner" || role === "manager";
  const [rules, setRules] = useState<Rule[]>([]);
  const [fromStatus, setFrom] = useState<Status>("TODO");
  const [toStatus, setTo] = useState<Status>("IN_PROGRESS");
  const [enabled, setEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [denied, setDenied] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const load = useCallback(async (next?: string) => {
    setLoading(true); setError("");
    try {
      const page = await apiRequest<{ data: Rule[]; nextCursor: string | null }>(`${base}?limit=50${next ? `&cursor=${encodeURIComponent(next)}` : ""}`);
      setRules(old => next ? [...old, ...page.data.filter(row => !old.some(item => item.id === row.id))] : page.data);
      setCursor(page.nextCursor); setDenied(false);
    } catch (cause) {
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) { setRules([]); setDenied(true); setEditing(null); }
      setError("Could not load workflow rules. Try again.");
    } finally { setLoading(false); }
  }, [base]);
  useEffect(() => { const timer = setTimeout(() => { void load(); }, 0); return () => clearTimeout(timer); }, [load]);
  function failure(cause: unknown) {
    if (cause instanceof ApiError && cause.status === 409) return "A rule for this transition and assignee policy already exists.";
    if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) { setDenied(true); setRules([]); setEditing(null); return "Workflow access is no longer available."; }
    if (cause instanceof ApiError && cause.status === 400) return "Choose two different supported statuses.";
    return "Could not save the workflow rule. Try again.";
  }
  async function create(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    if (fromStatus === toStatus) { setError("Choose two different statuses."); return; }
    setBusy(true); setError("");
    try { await apiRequest(base, "POST", { fromStatus, toStatus, recipientPolicy: "assignee", enabled }); await load(); }
    catch (cause) { setError(failure(cause)); } finally { setBusy(false); }
  }
  async function update(rule: Rule, changes: { fromStatus?: Status; toStatus?: Status; enabled?: boolean }) {
    if (busy) return;
    const from = changes.fromStatus ?? rule.fromStatus, to = changes.toStatus ?? rule.toStatus;
    if (from === to) { setError("Choose two different statuses."); return; }
    setBusy(true); setError("");
    try { const { rule: saved } = await apiRequest<{ rule: Rule }>(`${base}/${rule.id}`, "PATCH", changes); setRules(old => old.map(item => item.id === saved.id ? saved : item)); setEditing(null); }
    catch (cause) { setError(failure(cause)); } finally { setBusy(false); }
  }
  return <section aria-labelledby="workflow-title" className="space-y-4 rounded-2xl border border-stone-200 bg-white p-6 sm:p-8">
    <div><h2 id="workflow-title" className="text-xl font-semibold">Workflow rules</h2><p className="mt-1 text-sm text-stone-600">Matching status changes notify the eligible task assignee.</p></div>
    {error && <><Notice error>{error}</Notice><button type="button" className="text-teal-800 underline" onClick={() => void load()}>Retry rules</button></>}
    {loading && <Notice>Loading workflow rules…</Notice>}
    {!loading && !error && rules.length === 0 && <Notice>No workflow rules yet.</Notice>}
    {!denied && <ul className="divide-y divide-stone-200">{rules.map(rule => <li key={rule.id} className="space-y-2 py-3">
      <p className="font-medium">{label(rule.fromStatus)} → {label(rule.toStatus)} <span className="text-sm font-normal text-stone-600">· {rule.enabled ? "Enabled" : "Disabled"} · Assignee</span></p>
      {canWrite && <div className="flex flex-wrap gap-2"><button type="button" disabled={busy} className="text-teal-800 underline" onClick={() => { setEditing(rule.id); setFrom(rule.fromStatus); setTo(rule.toStatus); setEnabled(rule.enabled); }}>Edit rule</button>
        <button type="button" disabled={busy} className="text-teal-800 underline" onClick={() => void update(rule, { enabled: !rule.enabled })}>{rule.enabled ? "Disable" : "Enable"} rule</button></div>}
      {canWrite && editing === rule.id && <form onSubmit={event => { event.preventDefault(); void update(rule, { fromStatus, toStatus, enabled }); }} className="flex flex-wrap items-end gap-3"><StatusSelect title="From status" value={fromStatus} set={setFrom}/><StatusSelect title="To status" value={toStatus} set={setTo}/><label className="flex items-center gap-2"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)}/>Enabled</label><button disabled={busy} className={action}>Save rule</button><button type="button" onClick={() => setEditing(null)}>Cancel</button></form>}
    </li>)}</ul>}
    {cursor && <button type="button" disabled={loading} className="text-teal-800 underline" onClick={() => void load(cursor)}>Load more rules</button>}
    {canWrite && !denied && <form onSubmit={create} className="flex flex-wrap items-end gap-3 border-t border-stone-200 pt-4"><StatusSelect title="New from status" value={fromStatus} set={setFrom}/><StatusSelect title="New to status" value={toStatus} set={setTo}/><label className="flex items-center gap-2"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)}/>Enabled</label><button disabled={busy} className={action}>Create rule</button></form>}
  </section>;
}
function StatusSelect({ title, value, set }: { title: string; value: Status; set: (value: Status) => void }) {
  return <label className="text-sm">{title}<select aria-label={title} value={value} onChange={event => set(event.target.value as Status)} className="mt-1 block rounded-lg border border-stone-300 bg-white px-3 py-2">{statuses.map(status => <option key={status} value={status}>{label(status)}</option>)}</select></label>;
}
