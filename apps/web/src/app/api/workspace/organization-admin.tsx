"use client";

import { useQuery, type QueryClient } from "@tanstack/react-query";
import { type ReactNode } from "react";
import { organizationDetails, type OrganizationDetail } from "./organization-queries";
import { useWorkspace } from "./workspace-context";
import { invalidateWorkspaceQueries, isAccessError, useWorkspaceQuerySession, workspaceKeys, type QuerySession } from "./workspace-query";

export const adminPanel = "workspace-surface";
export const adminInput = "workspace-input";
export const adminButton = "workspace-header-button disabled:opacity-50";
export const adminPrimary = "workspace-primary-action disabled:opacity-50";

export async function refreshAdministration(client: QueryClient, session: QuerySession, organizationId: string) {
  await Promise.all([
    invalidateWorkspaceQueries(client, workspaceKeys.directory(session)),
    invalidateWorkspaceQueries(client, workspaceKeys.organization(session, organizationId)),
  ]);
}

export function OwnerAdministration({ organizationId, children }: {
  organizationId: string;
  children: (organization: OrganizationDetail) => ReactNode;
}) {
  const session = useWorkspaceQuerySession();
  const workspace = useWorkspace();
  const role = workspace.organizations.find(item => item.id === organizationId)?.membership?.role;
  const detail = useQuery({ ...organizationDetails(session, organizationId), enabled: role === "owner" });
  if (workspace.loading || (role === "owner" && detail.isPending)) return <p role="status">Loading organization administration…</p>;
  if (workspace.error && !role || detail.error && !detail.data && !isAccessError(detail.error)) return <div className="space-y-3">
    <p role="alert">Organization administration is temporarily unavailable.</p>
    <button type="button" className={adminButton} onClick={workspace.refresh}>Try again</button>
  </div>;
  if (role !== "owner" || isAccessError(detail.error) || detail.data?.membership.role !== "owner") {
    return <p role="status">Organization administration is available to current owners.</p>;
  }
  return children(detail.data);
}
