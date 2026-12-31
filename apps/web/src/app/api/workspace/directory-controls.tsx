import { useEffect, useState } from "react";

export function useDirectoryFilters() {
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState({ search: "", status: "", pages: [] as string[] });
  useEffect(() => {
    const timer = setTimeout(() => setFilters(old => old.search === search.trim() ? old :
      { ...old, search: search.trim(), pages: [] }), 250);
    return () => clearTimeout(timer);
  }, [search]);
  return { search, setSearch, filters, cursor: filters.pages.at(-1),
    setStatus: (status: string) => setFilters(old => ({ ...old, status, pages: [] })),
    next: (cursor: string) => setFilters(old => ({ ...old, pages: [...old.pages, cursor] })),
    previous: () => setFilters(old => ({ ...old, pages: old.pages.slice(0, -1) })),
  };
}

export function DirectoryPages({ directory, nextCursor, label }: {
  directory: ReturnType<typeof useDirectoryFilters>; nextCursor?: string | null; label: string;
}) {
  if (!directory.cursor && !nextCursor) return null;
  return <nav aria-label={label} className="flex flex-wrap items-center gap-3 p-3">
    <button className="workspace-header-button" disabled={!directory.cursor} onClick={directory.previous}>Previous</button>
    <span>Page {directory.filters.pages.length + 1}</span>
    <button className="workspace-header-button" disabled={!nextCursor} onClick={() => nextCursor && directory.next(nextCursor)}>Next</button>
  </nav>;
}
