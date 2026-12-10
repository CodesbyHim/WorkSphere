"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { apiRequest, ApiError } from "@/lib/auth-client";

export type WorkspaceRole = "owner" | "manager" | "member" | "auditor";
export type Organization = { id: string; name: string; slug: string; createdAt: string };
export type OrganizationAccess = Organization & { membership: { id: string; role: WorkspaceRole } | null };
export type Project = { id: string; organizationId: string; projectKey: string; title: string; createdAt: string };

type ContextValue = {
  organizations: OrganizationAccess[];
  organization: OrganizationAccess | null;
  projects: Project[];
  loading: boolean;
  projectsLoading: boolean;
  error: string;
  projectsError: string;
  selectOrganization: (id: string) => void;
  refresh: () => void;
};

const WorkspaceContext = createContext<ContextValue | null>(null);
const preferenceKey = "worksphere.organization";

function message(error: unknown) {
  if (error instanceof ApiError && error.status === 403) return "You do not have access to this organization.";
  if (error instanceof ApiError && error.status === 404) return "This organization is no longer available.";
  return "Workspace data is temporarily unavailable. Please try again.";
}

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [organizations, setOrganizations] = useState<OrganizationAccess[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [error, setError] = useState("");
  const [projectsError, setProjectsError] = useState("");
  const [reload, setReload] = useState(0);
  const refresh = useCallback(() => setReload((value) => value + 1), []);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    apiRequest<{ data: OrganizationAccess[] }>("organizations?limit=100").then((result) => {
      if (!current) return;
      setOrganizations(result.data);
      const stored = window.localStorage.getItem(preferenceKey);
      const next = result.data.some((item) => item.id === stored) ? stored! : result.data[0]?.id ?? "";
      setSelectedId(next);
      if (next) window.localStorage.setItem(preferenceKey, next);
    }).catch((cause) => { if (current) setError(message(cause)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [reload]);

  const organization = organizations.find((item) => item.id === selectedId) ?? null;

  useEffect(() => {
    let current = true;
    setProjects([]);
    setProjectsError("");
    if (!organization) { setProjectsLoading(false); return () => { current = false; }; }
    setProjectsLoading(true);
    apiRequest<{ data: Project[] }>(`organizations/${organization.id}/projects?limit=100`).then((result) => {
      if (current) setProjects(result.data);
    }).catch((cause) => { if (current) setProjectsError(message(cause)); })
      .finally(() => { if (current) setProjectsLoading(false); });
    return () => { current = false; };
  }, [organization?.id]);

  useEffect(() => {
    const clear = () => { setOrganizations([]); setSelectedId(""); setProjects([]); window.localStorage.removeItem(preferenceKey); };
    window.addEventListener("worksphere-session-ended", clear);
    return () => window.removeEventListener("worksphere-session-ended", clear);
  }, []);

  const value = useMemo<ContextValue>(() => ({ organizations, organization, projects, loading, projectsLoading, error, projectsError,
    selectOrganization: (id) => { if (organizations.some((item) => item.id === id)) { setSelectedId(id); window.localStorage.setItem(preferenceKey, id); } },
    refresh, }), [organizations, organization, projects, loading, projectsLoading, error, projectsError, refresh]);
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace() {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error("useWorkspace must be used inside WorkspaceProvider");
  return value;
}
