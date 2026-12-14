"use client";

import { QueryCache, QueryClient, QueryClientProvider, type QueryKey } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { ApiError, getSessionGeneration } from "@/lib/auth-client";

export type QuerySession = { userId: string; generation: number };

function pageFilters(limit = 100) {
  return { limit: Number.isInteger(limit) ? Math.max(1, Math.min(100, limit)) : 100 };
}

const sessionKey = ({ userId, generation }: QuerySession) => ["session", userId, generation] as const;
const directoryKey = (session: QuerySession) => [...sessionKey(session), "organizations"] as const;
const organizationKey = (session: QuerySession, organizationId: string) =>
  [...sessionKey(session), "org", organizationId] as const;
const adminKey = (session: QuerySession, organizationId: string) =>
  [...organizationKey(session, organizationId), "administration"] as const;
const projectKey = (session: QuerySession, organizationId: string, projectId: string) =>
  [...organizationKey(session, organizationId), "project", projectId] as const;

export const workspaceKeys = {
  session: sessionKey,
  directory: directoryKey,
  organizations: (session: QuerySession, limit?: number) => [...directoryKey(session), pageFilters(limit)] as const,
  organization: organizationKey,
  detail: (session: QuerySession, organizationId: string) => [...organizationKey(session, organizationId), "detail"] as const,
  administration: adminKey,
  project: projectKey,
  projectAdministration: (session: QuerySession, organizationId: string, filters: {
    search: string; cursor: string | null; limit: number;
  }) => [...adminKey(session, organizationId), "projects", { ...filters, search: filters.search.trim().toLowerCase() }] as const,
  projectPeople: (session: QuerySession, organizationId: string, projectId: string,
    directory: "grants" | "grant-candidates" | "assignees") => [
    ...(directory === "assignees" ? organizationKey : adminKey)(session, organizationId),
    "project", projectId, directory,
  ] as const,
  teams: (session: QuerySession, organizationId: string) => [...organizationKey(session, organizationId), "teams"] as const,
  teamCandidates: (session: QuerySession, organizationId: string) =>
    [...adminKey(session, organizationId), "team-candidates"] as const,
  members: (session: QuerySession, organizationId: string, filters: {
    search: string; role: string; cursor: string | null; limit: number;
  }) => [...adminKey(session, organizationId), "members", { ...filters, search: filters.search.trim().toLowerCase() }] as const,
  invitations: (session: QuerySession, organizationId: string, cursor?: string | null) =>
    [...adminKey(session, organizationId), "invitations", cursor ?? null] as const,
  projects: (session: QuerySession, organizationId: string, limit?: number) =>
    [...organizationKey(session, organizationId), "projects", pageFilters(limit)] as const,
  comments: (session: QuerySession, organizationId: string, projectId: string, taskId: string, limit: number) =>
    [...projectKey(session, organizationId, projectId), "tasks", taskId, "comments", { limit }] as const,
  auditOrganization: (session: QuerySession, organizationId: string, action: string, limit: number) =>
    [...organizationKey(session, organizationId), "audit", "organization", { action, limit }] as const,
  auditProject: (session: QuerySession, organizationId: string, projectId: string, action: string, limit: number) =>
    [...projectKey(session, organizationId, projectId), "audit", "project", { action, limit }] as const,
};

export function isAccessError(error: unknown) {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}

export async function withdrawAuditQueries(client: QueryClient, session: QuerySession, organizationId: string, projectId?: string) {
  const prefix = projectId
    ? [...workspaceKeys.project(session, organizationId, projectId), "audit"]
    : [...workspaceKeys.organization(session, organizationId)];
  const matches = client.getQueryCache().findAll({ queryKey: prefix }).filter(query => {
    const key = query.queryKey;
    return key.includes("audit");
  });
  const keys = matches.map(query => query.queryKey);
  await Promise.all(keys.map(queryKey => client.cancelQueries({ queryKey, exact: true })));
  for (const queryKey of keys) client.removeQueries({ queryKey, exact: true });
  await Promise.all(keys.map(queryKey => client.refetchQueries({ queryKey, exact: true, type: "active" })));
}

export async function invalidateWorkspaceQueries(client: QueryClient, queryKey: QueryKey) {
  await client.cancelQueries({ queryKey });
  await client.invalidateQueries({ queryKey });
}

export async function reconcileWorkspaceQueries(client: QueryClient, queryKey: QueryKey) {
  // Let active reads settle before refetching so routine hints preserve requested pages.
  await client.refetchQueries({ queryKey, type: "active", fetchStatus: "fetching" }, { cancelRefetch: false });
  await client.invalidateQueries({ queryKey }, { cancelRefetch: false });
}

export function invalidateTeamQueries(client: QueryClient, session: QuerySession, organizationId: string) {
  return Promise.all([
    invalidateWorkspaceQueries(client, workspaceKeys.teams(session, organizationId)),
    invalidateWorkspaceQueries(client, workspaceKeys.teamCandidates(session, organizationId)),
  ]);
}

export function createWorkspaceQueryClient() {
  return new QueryClient({
    queryCache: new QueryCache({
      onError(error, query) {
        if (isAccessError(error)) query.setState({ data: undefined, dataUpdatedAt: 0 });
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: (failureCount, error) =>
          failureCount < 2 && error instanceof ApiError && [0, 502, 503, 504].includes(error.status),
        retryDelay: (attempt) => Math.min(2_000, 500 * 2 ** attempt) * (0.5 + Math.random() * 0.5),
      },
      mutations: { retry: false, networkMode: "always", gcTime: 0 },
    },
  });
}

const SessionContext = createContext<QuerySession | null>(null);

export function WorkspaceQueryProvider({ userId, children }: { userId: string; children: ReactNode }) {
  const [client] = useState(createWorkspaceQueryClient);
  const [generation, setGeneration] = useState(getSessionGeneration);
  const session = useMemo(() => ({ userId, generation }), [userId, generation]);
  useEffect(() => {
    const clear = () => {
      client.clear();
      setGeneration(getSessionGeneration());
    };
    window.addEventListener("worksphere-session-invalidated", clear);
    return () => {
      window.removeEventListener("worksphere-session-invalidated", clear);
      client.clear();
    };
  }, [client]);
  return <QueryClientProvider client={client}><SessionContext.Provider value={session}>{children}</SessionContext.Provider></QueryClientProvider>;
}

export function useWorkspaceQuerySession() {
  const session = useContext(SessionContext);
  if (!session) throw new Error("Workspace queries require a verified session");
  return session;
}
