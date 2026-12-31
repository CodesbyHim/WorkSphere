import { queryOptions } from "@tanstack/react-query";
import { apiRequest } from "@/lib/auth-client";
import type { Organization, OrganizationAccess, Project, WorkspaceRole } from "./workspace-context";
import { workspaceKeys, type QuerySession } from "./workspace-query";

type Page<T> = { data: T[]; nextCursor: string | null };
export const organizationRoles = ["owner", "manager", "member", "auditor"] as const;
export type MemberReview = { role: WorkspaceRole; joinedAt: string; enabled: boolean };
export type OrganizationMember = MemberReview & {
  id: string;
  user: { displayName: string; normalizedEmail: string };
};
export type OrganizationDetail = Organization & {
  membership: { id: string; role: WorkspaceRole; joinedAt: string };
};
export type OrganizationInvitation = {
  id: string;
  normalizedEmail: string;
  offeredRole: WorkspaceRole;
  state: "pending" | "accepted" | "revoked" | "expired";
  emailDeliveryStatus: "queued" | "submitted" | "delivered" | "failed" | "bounced" | "uncertain" | "cancelled" | "compacted" | null;
  sponsor: { membershipId: string; displayName: string };
  createdAt: string;
  expiresAt: string;
};
export function reviewedMember({ role, joinedAt, enabled }: MemberReview): MemberReview {
  return { role, joinedAt, enabled };
}

export function organizationDetails(session: QuerySession, organizationId: string) {
  return queryOptions({
    queryKey: workspaceKeys.detail(session, organizationId),
    queryFn: async ({ signal }) => {
      const result = await apiRequest<{ organization: OrganizationDetail }>(`organizations/${organizationId}`, "GET", undefined, { signal });
      return result.organization;
    },
  });
}

export function organizationMembers(session: QuerySession, organizationId: string, search: string, role: string, cursor: string | null) {
  return queryOptions({
    queryKey: workspaceKeys.members(session, organizationId, { search, role, cursor, limit: 25 }),
    queryFn: ({ queryKey, signal }) => {
      const filters = queryKey[7];
      const params = new URLSearchParams({ limit: String(filters.limit) });
      if (filters.search) params.set("search", filters.search);
      if (filters.role) params.set("role", filters.role);
      if (filters.cursor) params.set("cursor", filters.cursor);
      return apiRequest<Page<OrganizationMember>>(`organizations/${organizationId}/memberships?${params}`, "GET", undefined, { signal });
    },
  });
}

export function organizationInvitations(session: QuerySession, organizationId: string, cursor: string | null) {
  return queryOptions({
    queryKey: workspaceKeys.invitations(session, organizationId, cursor),
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ limit: "25" });
      if (cursor) params.set("cursor", cursor);
      return apiRequest<Page<OrganizationInvitation>>(`organizations/${organizationId}/invitations?${params}`, "GET", undefined, { signal });
    },
  });
}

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

export function organizationProjects(session: QuerySession, organizationId: string, search = "", cursor?: string) {
  const firstPage = workspaceKeys.projects(session, organizationId);
  const params = new URLSearchParams({ limit: String(firstPage[6].limit) });
  if (search) params.set("search", search);
  if (cursor) params.set("cursor", cursor);
  return queryOptions({
    queryKey: search || cursor ? [...firstPage, search, cursor ?? null] : firstPage,
    queryFn: ({ signal }) => apiRequest<Page<Project>>(
      `organizations/${organizationId}/projects?${params}`, "GET", undefined, { signal }),
  });
}
