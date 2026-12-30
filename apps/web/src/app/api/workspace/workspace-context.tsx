"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError } from "@/lib/auth-client";
import { organizationDirectory, organizationProjects } from "./organization-queries";
import { invalidateWorkspaceQueries, isAccessError, reconcileWorkspaceQueries, useWorkspaceQuerySession, workspaceKeys, withdrawAuditQueries } from "./workspace-query";

export type WorkspaceRole = "owner" | "manager" | "member" | "auditor";
export type Organization = { id: string; name: string; slug: string; createdAt: string };
export type OrganizationAccess = Organization & { membership: { id: string; role: WorkspaceRole } | null };
export type Project = { id: string; organizationId: string; projectKey: string; title: string; createdAt: string };

type ContextValue = {
  displayName?: string;
  platformAdmin?: boolean;
  organizations: OrganizationAccess[];
  organization: OrganizationAccess | null;
  projects: Project[];
  loading: boolean;
  projectsLoading: boolean;
  error: string;
  projectsError: string;
  selectOrganization: (id: string) => boolean;
  refresh: () => void;
  reconcile: () => void;
};

const WorkspaceContext = createContext<ContextValue | null>(null);
const preferenceKey = "worksphere.organization";
const noOrganizations: OrganizationAccess[] = [];

export function organizationRouteId(pathname: string | null) {
  return pathname?.match(/^\/api\/workspace\/organizations\/([^/]+)/)?.[1];
}

function preferredOrganization() {
  if (typeof window === "undefined") return "";
  try { return window.localStorage.getItem(preferenceKey) ?? ""; }
  catch { return ""; }
}

function storePreference(id: string) {
  try {
    if (id) window.localStorage.setItem(preferenceKey, id);
    else window.localStorage.removeItem(preferenceKey);
  } catch {
    // Organization switching remains available when storage is blocked.
  }
}

function message(error: unknown) {
  if (error instanceof ApiError && error.status === 403) return "You do not have access to this organization.";
  if (error instanceof ApiError && error.status === 404) return "This organization is no longer available.";
  return "Workspace data is temporarily unavailable. Please try again.";
}

export function WorkspaceProvider({ children, paused, user }: { children: ReactNode; paused: boolean; user?: { displayName: string; platformAdmin: boolean } }) {
  const session = useWorkspaceQuerySession();
  const client = useQueryClient();
  const pathname = usePathname();
  const routeId = organizationRouteId(pathname);
  const [preferredId, setPreferredId] = useState(preferredOrganization);
  const directory = useQuery({ ...organizationDirectory(session), enabled: !paused });
  const results = isAccessError(directory.error) ? noOrganizations : directory.data ?? noOrganizations;
  const selected = routeId
    ? results.find(({ id }) => id === routeId)
    : results.find(({ id }) => id === preferredId) ?? results[0];
  const selectedId = selected?.id ?? "";
  if (selectedId && selectedId !== preferredId) setPreferredId(selectedId);
  const projects = useQuery({ ...organizationProjects(session, selectedId), enabled: !paused && Boolean(selectedId) });
  const scopeDenied = isAccessError(projects.error);
  const previousId = useRef("");
  const previousDirectory = useRef<OrganizationAccess[]>([]);

  const refresh = useCallback(() => {
    if (paused) return;
    void invalidateWorkspaceQueries(client, workspaceKeys.directory(session));
    if (selectedId) void invalidateWorkspaceQueries(client, workspaceKeys.organization(session, selectedId));
  }, [client, paused, session, selectedId]);

  const reconcile = useCallback(() => {
    if (paused) return;
    void reconcileWorkspaceQueries(client, workspaceKeys.directory(session));
    if (selectedId) void reconcileWorkspaceQueries(client, workspaceKeys.organization(session, selectedId));
  }, [client, paused, session, selectedId]);

  // Scope changes cancel obsolete readers and discard any cached tenant data.
  useEffect(() => {
    if (previousId.current && previousId.current !== selectedId) {
      client.removeQueries({ queryKey: workspaceKeys.organization(session, previousId.current) });
    }
    previousId.current = selectedId;
  }, [client, session, selectedId]);

  useEffect(() => {
    if (scopeDenied) {
      const queryKey = workspaceKeys.organization(session, selectedId);
      client.removeQueries({ queryKey, type: "inactive" });
      void invalidateWorkspaceQueries(client, workspaceKeys.directory(session));
    } else if (selectedId) storePreference(selectedId);
  }, [client, session, scopeDenied, selectedId]);

  useEffect(() => {
    if (!directory.isSuccess && !isAccessError(directory.error)) return;
    const currentDirectory = new Map(results.map(item => [item.id, item]));
    for (const previous of previousDirectory.current) {
      const current = currentDirectory.get(previous.id);
      if (!current) client.removeQueries({ queryKey: workspaceKeys.organization(session, previous.id) });
      else if (previous.membership?.role === "owner" && current.membership?.role !== "owner") {
        client.removeQueries({ queryKey: workspaceKeys.administration(session, previous.id) });
        void withdrawAuditQueries(client, session, previous.id);
      }
    }
    previousDirectory.current = results;
  }, [client, directory.error, directory.isSuccess, results, session]);

  useEffect(() => {
    const clear = () => storePreference("");
    window.addEventListener("worksphere-session-ended", clear);
    return () => window.removeEventListener("worksphere-session-ended", clear);
  }, []);

  const organizations = scopeDenied ? results.filter(({ id }) => id !== selectedId) : results;
  const value: ContextValue = {
    displayName: user?.displayName,
    platformAdmin: user?.platformAdmin,
    organizations,
    organization: scopeDenied ? null : selected ?? null,
    projects: scopeDenied ? [] : projects.data?.data ?? [],
    loading: directory.isPending,
    projectsLoading: Boolean(selectedId) && projects.isPending,
    error: directory.isError ? message(directory.error) : "",
    projectsError: projects.isError ? message(projects.error) : "",
    selectOrganization(id) {
      // Read current discovery data because a completed creation can select before the observer rerenders.
      const available = client.getQueryData(organizationDirectory(session).queryKey);
      if (!available?.some(item => item.id === id) || (scopeDenied && id === selectedId)) return false;
      setPreferredId(id);
      storePreference(id);
      return true;
    },
    refresh,
    reconcile,
  };
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace() {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error("useWorkspace must be used inside WorkspaceProvider");
  return value;
}
