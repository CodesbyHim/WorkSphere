import { queryOptions } from "@tanstack/react-query";
import { apiRequest } from "@/lib/auth-client";
import type { OrganizationAccess, Project } from "./workspace-context";
import { workspaceKeys, type QuerySession } from "./workspace-query";

type Page<T> = { data: T[]; nextCursor: string | null };

export function organizationDirectory(session: QuerySession) {
  return queryOptions({
    queryKey: workspaceKeys.organizations(session),
    async queryFn({ signal, queryKey }) {
      const { limit } = queryKey[4];
      const params = new URLSearchParams({ limit: String(limit) });
      const organizations = new Map<string, OrganizationAccess>();
      const cursors = new Set<string>();
      for (;;) {
        signal.throwIfAborted();
        const page = await apiRequest<Page<OrganizationAccess>>(`organizations?${params}`, "GET", undefined, { signal });
        for (const organization of page.data) organizations.set(organization.id, organization);
        if (page.nextCursor === null) return [...organizations.values()];
        if (!page.nextCursor || cursors.has(page.nextCursor)) throw new Error("Invalid organization pagination");
        cursors.add(page.nextCursor);
        params.set("cursor", page.nextCursor);
      }
    },
  });
}

export function organizationProjects(session: QuerySession, organizationId: string) {
  return queryOptions({
    queryKey: workspaceKeys.projects(session, organizationId),
    async queryFn({ signal, queryKey }) {
      const { limit } = queryKey[6];
      const result = await apiRequest<Page<Project>>(
        `organizations/${organizationId}/projects?limit=${limit}`, "GET", undefined, { signal },
      );
      return result.data;
    },
  });
}
