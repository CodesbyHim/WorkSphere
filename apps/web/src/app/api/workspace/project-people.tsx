"use client";

import { useQuery } from "@tanstack/react-query";
import { useState, useEffect } from "react";
import { apiRequest } from "@/lib/auth-client";
import { adminButton, adminInput } from "./organization-admin";
import { isAccessError, useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";
import { useTeamPages } from "./team-pages";

export type Candidate = { memberId: string; displayName: string; role: string };
export type Grant = { memberId: string; grantedAt: string; member: {
  role: string; user: { displayName: string; enabled: boolean };
} };
type Directory = "grants" | "grant-candidates" | "assignees";

export function useProjectPeople<T extends Grant | Candidate>(base: string, directory: Directory,
  filters: { search: string; cursor: string | null }) {
  const session = useWorkspaceQuerySession();
  const [, org, , project] = base.split("/");
  const limit = 25;
  const params = new URLSearchParams({ limit: String(limit) });
  if (directory === "grants") params.set("active", "true");
  if (filters.search) params.set("search", filters.search);
  if (filters.cursor) params.set("cursor", filters.cursor);
  return useQuery({
    queryKey: [...workspaceKeys.projectPeople(session, org, project, directory), { ...filters, limit }],
    queryFn: ({ signal }) => apiRequest<{ data: T[]; nextCursor: string | null }>(
      `${base}/${directory}?${params}`, "GET", undefined, { signal }),
    // An inactive page must never supply stale choices after access changes.
    gcTime: 0,
  });
}

export function AssigneePicker({ base, value, name, onChange, onDenied, filter = false }: {
  base: string; value: string; name?: string; onChange: (id: string, name: string) => void;
  onDenied?: () => void; filter?: boolean;
}) {
  const [term, setTerm] = useState("");
  const [search, setSearch] = useState("");
  const pages = useTeamPages();
  const query = useProjectPeople<Candidate>(base, "assignees", { ...pages.filters, search });
  const rows = query.data?.data ?? [];
  const next = query.data?.nextCursor;
  function apply() { setSearch(term.trim()); pages.first(); }
  useEffect(() => { if (isAccessError(query.error)) onDenied?.(); }, [query.error, onDenied]);
  if (isAccessError(query.error)) return <p role="alert">Assignee choices are no longer available.</p>;
  return <div className="min-w-0 space-y-2">
    <div className="flex flex-wrap items-end gap-2">
      <label className="min-w-0 grow">Find assignees
        <input type="search" className={adminInput} maxLength={120} value={term} onChange={e => setTerm(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); apply(); } }} />
      </label>
      <button type="button" className={adminButton} onClick={apply}>Search assignees</button>
    </div>
    <label className="block">{filter ? "Filter tasks by assignee" : "Assignee"}<select className={`${adminInput} min-w-0`} value={value} onChange={event => {
      const id = event.target.value;
      onChange(id, rows.find(row => row.memberId === id)?.displayName ?? "");
    }}>
      <option value="">{filter ? "All assignees" : "Unassigned"}</option>
      {filter && <option value="none">Unassigned</option>}
      {value && value !== "none" && !rows.some(row => row.memberId === value) &&
        <option value={value} disabled>{name || "Current selection"} (outside these choices)</option>}
      {rows.map(row => <option key={row.memberId} value={row.memberId}>{row.displayName}</option>)}
    </select></label>
    {query.isPending && <p role="status">Loading assignees…</p>}
    {query.isError && <p role="alert">Could not load assignees. <button className={adminButton} type="button"
      onClick={() => void query.refetch()}>Retry assignees</button></p>}
    {query.isSuccess && !rows.length && <p role="status">{search ? "No matching assignees." : "No eligible assignees on this page."}</p>}
    {(pages.page > 1 || next) && <nav className="flex flex-wrap gap-2" aria-label="Assignee pages">
      <button type="button" className={adminButton} disabled={pages.page === 1} onClick={pages.previous}>Previous assignees</button>
      <button type="button" className={adminButton} disabled={!next || query.isFetching} onClick={() => next && pages.next(next)}>Next assignees</button>
    </nav>}
  </div>;
}
