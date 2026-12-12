"use client";

import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import { apiRequest } from "@/lib/auth-client";
import { useLiveHint } from "./live-events";
import { isAccessError, reconcileWorkspaceQueries, useWorkspaceQuerySession, workspaceKeys } from "./workspace-query";

export type Milestone = { id: string; title: string; dueOn: string | null };
export type Task = {
  id: string; title: string; description: string; status: string; priority: string; version: number;
  dueOn: string | null; milestoneId: string | null; assigneeId: string | null; parentId: string | null;
  assignee?: { member: { user: { displayName: string } } } | null;
  createdAt: string; updatedAt: string;
};

export const statuses = ["TODO", "IN_PROGRESS", "IN_REVIEW", "DONE", "BLOCKED"];
export const priorities = ["LOW", "MEDIUM", "HIGH", "URGENT"];
export type TaskFilters = Partial<Record<"status" | "priority" | "assigneeId" | "milestoneId" | "parentId" | "overdue", string>>;
type Page<T> = { data: T[]; nextCursor: string | null };

export function useProjectWorkKey(base: string) {
  const session = useWorkspaceQuerySession();
  const [, organizationId, , projectId] = base.split("/");
  return workspaceKeys.project(session, organizationId, projectId);
}

export function useWorkCollection<T extends Milestone | Task>(
  base: string, resource: "tasks" | "milestones", filters: TaskFilters = {},
) {
  const key = useProjectWorkKey(base);
  const limit = resource === "tasks" ? 20 : 25;
  const query = useInfiniteQuery({
    queryKey: [...key, resource, "collection", { limit, ...filters }],
    initialPageParam: null as string | null,
    getNextPageParam: (last: Page<T>) => last.nextCursor || undefined,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: String(limit), ...filters });
      if (pageParam) params.set("cursor", pageParam);
      return apiRequest<Page<T>>(`${base}/${resource}?${params}`, "GET", undefined, { signal });
    },
    gcTime: 0,
  });
  const denied = isAccessError(query.error);
  const records = new Map<string, T>();
  if (!denied) {
    for (const page of query.data?.pages ?? []) {
      for (const row of page.data) records.set(row.id, row);
    }
  }
  return { ...query, denied, rows: [...records.values()] };
}

export function useWorkReference<T>(base: string, resource: "milestones" | "tasks", id?: string | null) {
  const key = useProjectWorkKey(base);
  return useQuery({
    queryKey: [...key, resource, "detail", id],
    enabled: Boolean(id),
    queryFn: ({ signal }) => apiRequest<T>(`${base}/${resource}/${id}`, "GET", undefined, { signal }),
    gcTime: 0,
  });
}

// Batch project resource invalidations delivered together by the live event bus.
export function useProjectWorkLive(base: string) {
  const client = useQueryClient();
  const session = useWorkspaceQuerySession();
  const [, organizationId, , projectId] = base.split("/");
  const pending = useRef(new Set<string>());
  useLiveHint(useCallback(hint => {
    if (hint.organizationId !== organizationId || hint.type === "reconcile" || hint.projectId !== projectId) return;
    const resource = hint.type === "tasks.changed" ? "tasks" : hint.type === "milestones.changed" ? "milestones" : null;
    if (!resource) return;
    const batch = pending.current;
    if (!batch.size) queueMicrotask(() => {
      const project = workspaceKeys.project(session, organizationId, projectId);
      for (const name of batch) void reconcileWorkspaceQueries(client, [...project, name]);
      batch.clear();
    });
    batch.add(resource);
  }, [client, session, organizationId, projectId]));
}
