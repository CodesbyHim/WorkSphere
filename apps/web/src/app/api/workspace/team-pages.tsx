"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { ApiError } from "@/lib/auth-client";
import { adminButton, adminInput } from "./organization-admin";
import { isAccessError } from "./workspace-query";

export function useTeamPages() {
  const [search, setSearch] = useState("");
  const [cursors, setCursors] = useState<Array<string | null>>([null]);
  return {
    filters: { search, cursor: cursors.at(-1) ?? null },
    page: cursors.length,
    first: () => setCursors([null]),
    previous: () => setCursors(current => current.length > 1 ? current.slice(0, -1) : current),
    next: (cursor: string) => setCursors(current => current.at(-1) === cursor ? current : [...current, cursor]),
    apply(event: FormEvent<HTMLFormElement>) {
      event.preventDefault();
      setSearch(String(new FormData(event.currentTarget).get("search") ?? "").trim());
      setCursors([null]);
    },
  };
}

export function TeamPages<T>({ pages, query, title, searchLabel, empty, children }: {
  pages: ReturnType<typeof useTeamPages>;
  query: UseQueryResult<{ data: T[]; nextCursor: string | null }>;
  title: string;
  searchLabel: string;
  empty: string;
  children: (rows: T[]) => ReactNode;
}) {
  const denied = isAccessError(query.error);
  const next = query.data?.nextCursor;
  const rows = query.data?.data ?? [];
  const invalid = pages.page > 1 && query.error instanceof ApiError && query.error.code === "INVALID_QUERY";
  return <div className="space-y-4">
    <form onSubmit={pages.apply} className="flex flex-wrap items-end gap-3">
      <label className="min-w-0 basis-64 text-sm font-medium">{searchLabel}
        <input type="search" name="search" maxLength={120} className={adminInput} />
      </label>
      <button type="submit" className={adminButton}>Search</button>
    </form>
    {query.isPending && <p role="status">Loading {title}…</p>}
    {query.isError && <div className="space-y-2">
      <p role="alert">{denied ? "This information is no longer available." : invalid
        ? "This page is no longer available. Return to the first page." : `Could not load ${title}.`}</p>
      {!denied && <button type="button" className={adminButton} onClick={() => {
        if (invalid) pages.first(); else void query.refetch();
      }}>{invalid ? "First page" : "Try again"}</button>}
    </div>}
    {query.isSuccess && (rows.length ? children(rows) : <p role="status">{pages.filters.search
      ? `No matching ${title}.` : pages.page > 1 ? `No ${title} on this page.` : empty}</p>)}
    {!denied && (pages.page > 1 || next) && <nav aria-label={`Pages for ${title}`} className="flex flex-wrap items-center gap-3">
      <button type="button" className={adminButton} disabled={pages.page === 1} onClick={pages.previous}>Previous</button>
      <span>Page {pages.page}</span>
      <button type="button" className={adminButton} disabled={!next || query.isFetching}
        onClick={() => { if (next) pages.next(next); }}>Next</button>
    </nav>}
  </div>;
}
