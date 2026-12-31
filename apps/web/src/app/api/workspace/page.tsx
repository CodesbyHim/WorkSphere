"use client";

import { DashboardOverview } from "./role-dashboard";
import Link from "next/link";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { OwnerGettingStarted } from "./owner-getting-started";
import { ProjectDirectory } from "./project-directory";
import { useWorkspace } from "./workspace-context";
import { WorkspaceIcon, type WorkspaceIconName } from "./workspace-primitives";
import { Notice } from "./workspace-notice";

export default function WorkspacePage() {
  const { organization, organizations, loading, error, projectsError, refresh, platformAdmin } = useWorkspace();
  const router = useRouter();
  const first = !loading && !error && !organizations.length && !platformAdmin;
  useEffect(() => {
    if (first) router.replace("/api/workspace/new-organization?first=1");
  }, [first, router]);
  if (loading) return <Notice>Loading your workspace…</Notice>;
  if (error || (!organization && projectsError)) return <section className="workspace-surface space-y-3">
    <h1 className="workspace-title">Workspace unavailable</h1><Notice error>{error || projectsError}</Notice>
    <button type="button" onClick={refresh} className="workspace-header-button">Try again</button>
  </section>;
  if (!organization) return <section id="organization-overview" className="workspace-hero">
    <div>
      <h1>Welcome to WorkSphere</h1>
      <p>You do not currently belong to an organization.</p>
    </div>
    <div className="flex flex-wrap gap-2">
      {platformAdmin && <Link href="/api/workspace/platform" className="workspace-primary-action"><WorkspaceIcon name="shield" />Platform administration</Link>}
      <Link href={first ? "/api/workspace/new-organization?first=1" : "/api/workspace/new-organization"}
        className={platformAdmin ? "workspace-header-button" : "workspace-primary-action"}><WorkspaceIcon name="plus" />Create your first organization</Link>
    </div>
  </section>;
  const base = `/api/workspace/organizations/${organization.id}`;
  const role = organization.membership?.role;
  const workspaceTitle = role === "owner" ? "Organization administration" : role === "manager" ? "Project manager workspace" : role === "member" ? "My work" : "Auditor workspace";
  const description = role === "owner"
    ? "Set up projects, invite teammates, and manage access for your organization."
    : role === "manager" ? "Open a project to plan milestones, manage tasks, and track delivery."
    : role === "member" ? "Review your assignments across projects and update their progress."
    : "Review project tasks, milestones, and activity with read-only access.";
  const primaryLinks: [string, string, WorkspaceIconName][] = role === "owner" ? [
    ["Project administration", "project-administration", "projects"],
    ["Organization settings", "settings", "settings"], ["Membership administration", "members", "people"],
    ["Invitations", "invitations", "mail"], ["Organization audit history", "audit", "history"], ["Teams", "teams", "people"],
  ] : [["Teams", "teams", "people"]];
  return <div className="workspace-page-stack">
    <section id="organization-overview" className="workspace-hero">
      <div className="min-w-0">
        <p className="workspace-hero-context">{workspaceTitle}</p>
        <h1>Welcome to {organization.name}</h1>
        <p>{description}</p>
      </div>
      {role === "owner" && <Link className="workspace-primary-action" href={`${base}/projects/new`}>
        <WorkspaceIcon name="plus" />New project
      </Link>}
    </section>
    {role && <DashboardOverview key={`${organization.id}:${role}`} organizationId={organization.id} role={role} />}
    <div className="workspace-overview-grid">
      <div className="workspace-page-stack min-w-0">
        {role === "owner" && <OwnerGettingStarted organizationId={organization.id} />}
        <ProjectDirectory organizationId={organization.id}
          title={role === "member" ? "Your projects" : role === "auditor" ? "Read-only projects" : "Authorized projects"}
          description={role === "owner" ? "Each project requires a personal access grant." : undefined}
          accessLabel={role === "auditor" ? "Read only" : undefined} />
      </div>
      <nav className="workspace-panel" aria-label={`${role ?? "Organization"} workspace actions`}>
        <div className="workspace-panel-heading"><h2>{role === "owner" ? "Organization tools" : "Quick links"}</h2></div>
        <ul className="workspace-shortcuts">{primaryLinks.map(([label, path, icon]) => <li key={label}>
          <Link href={`${base}/${path}`} className="workspace-shortcut">
            <WorkspaceIcon name={icon} />{label}<WorkspaceIcon name="arrow" size={15} />
          </Link>
        </li>)}</ul>
      </nav>
    </div>
  </div>;
}
