import { queryOptions } from "@tanstack/react-query";
import { apiRequest } from "@/lib/auth-client";
import type { WorkspaceRole } from "./workspace-context";
import { workspaceKeys, type QuerySession } from "./workspace-query";

export type Team = { id: string; organizationId: string; name: string; createdAt: string; rosterCount: number };
export type Candidate = { id: string; role: WorkspaceRole; user: { displayName: string } };
export type RosterEntry = { memberId: string; joinedAt: string; member: Candidate & { enabled: boolean } };
export type TeamFilters = { search: string; cursor: string | null };
type Page<T> = { data: T[]; nextCursor: string | null };

export const teamApiPath = (organizationId: string, teamId?: string) =>
  `organizations/${organizationId}/teams${teamId ? `/${teamId}` : ""}`;
export const teamWorkspacePath = (organizationId: string, teamId?: string) =>
  `/api/workspace/${teamApiPath(organizationId, teamId)}`;

function pagePath(path: string, { search, cursor }: TeamFilters) {
  const params = new URLSearchParams({ limit: "25" });
  if (search) params.set("search", search);
  if (cursor) params.set("cursor", cursor);
  return `${path}?${params}`;
}

export function teamDirectory(session: QuerySession, org: string, filters: TeamFilters) {
  return queryOptions({
    queryKey: [...workspaceKeys.teams(session, org), "directory", filters] as const,
    queryFn: ({ signal }) => apiRequest<Page<Team>>(pagePath(teamApiPath(org), filters), "GET", undefined, { signal }),
  });
}

export function teamDetail(session: QuerySession, org: string, teamId: string) {
  return queryOptions({
    queryKey: [...workspaceKeys.teams(session, org), teamId, "detail"] as const,
    queryFn: async ({ signal }) => {
      const result = await apiRequest<{ team: Team }>(teamApiPath(org, teamId), "GET", undefined, { signal });
      return result.team;
    },
  });
}

export function teamRoster(session: QuerySession, org: string, teamId: string, filters: TeamFilters) {
  return queryOptions({
    queryKey: [...workspaceKeys.teams(session, org), teamId, "roster", filters] as const,
    queryFn: ({ signal }) =>
      apiRequest<Page<RosterEntry>>(pagePath(`${teamApiPath(org, teamId)}/memberships`, filters), "GET", undefined, { signal }),
  });
}

export function teamCandidates(session: QuerySession, org: string, teamId: string, filters: TeamFilters) {
  return queryOptions({
    queryKey: [...workspaceKeys.teamCandidates(session, org), teamId, filters] as const,
    queryFn: ({ signal }) =>
      apiRequest<Page<Candidate>>(pagePath(`${teamApiPath(org, teamId)}/eligible-members`, filters), "GET", undefined, { signal }),
  });
}
