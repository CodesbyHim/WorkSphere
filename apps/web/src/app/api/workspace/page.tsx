"use client";

import Link from "next/link";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { OwnerGettingStarted } from "./owner-getting-started";
import { ProjectDirectory } from "./project-directory";
import { useWorkspace } from "./workspace-context";

export default function WorkspacePage() {
  const { organization, organizations, projects, loading, projectsLoading, error, projectsError, refresh, platformAdmin } = useWorkspace();
  const router = useRouter();
  const first = !loading && !error && !organizations.length && !platformAdmin;
  useEffect(() => {
    if (first) router.replace("/api/workspace/new-organization?first=1");
  }, [first, router]);
  if (loading) return <section role="status" className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-10">Loading your workspace…</section>;
  if (error) return <section role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-6 sm:p-10"><h1 className="text-xl font-semibold text-red-950">Workspace unavailable</h1><p className="mt-2 text-red-800">{error}</p><button type="button" onClick={refresh} className="mt-5 rounded-lg border border-red-300 px-4 py-2 font-medium text-red-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700">Try again</button></section>;
  if (!organization && projectsError) return <section className="rounded-2xl border border-red-200 bg-red-50 p-6 sm:p-10"><p role="alert" className="text-red-800">{projectsError}</p><button type="button" onClick={refresh} className="mt-5 rounded-lg border border-red-300 px-4 py-2 font-medium text-red-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700">Try again</button></section>;
  if (!organization) return <section id="organization-overview" className="workspace-hero">
    <h1>Welcome to WorkSphere</h1>
    <p>You do not currently belong to an organization.</p>
    <div className="mt-5 flex flex-wrap gap-3">
      <Link href={first ? "/api/workspace/new-organization?first=1" : "/api/workspace/new-organization"} className="workspace-primary-action">Create your first organization</Link>
      {platformAdmin && <Link href="/api/workspace/platform" className="workspace-header-button inline-flex items-center">Platform administration</Link>}
    </div>
  </section>;
  const base = `/api/workspace/organizations/${organization.id}`;
  const role = organization.membership?.role;
  const workspaceTitle = role === "owner" ? "Organization administration" : role === "manager" ? "Project manager workspace" : role === "member" ? "My work" : "Auditor workspace";
  const description = role === "owner"
    ? "Set up projects, invite teammates, and manage access for your organization."
    : role === "manager" ? "Open a project to plan milestones, manage tasks, and track delivery."
    : role === "member" ? "Open a project to see your assigned tasks and update their progress."
    : "Review project tasks, milestones, and activity with read-only access.";
  const primaryLinks = role === "owner" ? [
    ["Create a project", "projects/new"], ["Project administration", "project-administration"], ["Organization settings", "settings"],
    ["Membership administration", "members"], ["Invitations", "invitations"], ["Organization audit history", "audit"], ["Teams", "teams"],
  ] : role === "manager" ? [["Authorized projects", "#authorized-projects"], ["Teams", "teams"]]
    : role === "member" ? [["Assigned work", "#authorized-projects"], ["Teams", "teams"]]
      : [["Read-only projects", "#authorized-projects"], ["Teams", "teams"]];
  return <div className="workspace-page-stack">
    <section id="organization-overview" className="workspace-hero">
      <p className="workspace-hero-context">{workspaceTitle}</p>
      <h1>Welcome to {organization.name}</h1>
      <p>{description}</p>
    </section>
    <div className="workspace-overview-grid">
      <div className="workspace-page-stack min-w-0">
        <ProjectDirectory organizationId={organization.id} projects={projects} loading={projectsLoading} error={projectsError} onRetry={refresh}
          title={role === "member" ? "Assigned work and authorized projects" : role === "auditor" ? "Read-only authorized projects" : "Authorized projects"}
          description={role === "owner" ? "Project content requires a separate grant, even for organization owners." : "Projects shared with you in this organization."} />
        {role === "owner" && <OwnerGettingStarted organizationId={organization.id} />}
      </div>
      <nav className="workspace-panel" aria-label={`${role ?? "Organization"} workspace actions`}>
        <div className="workspace-panel-heading"><h2>{role === "owner" ? "Organization tools" : "Quick links"}</h2></div>
        <ul className="workspace-shortcuts">{primaryLinks.map(([label, path]) => <li key={label}>
          <Link href={path.startsWith("#") ? path : `${base}/${path}`}
            className={path === "projects/new" ? "workspace-primary-action" : "workspace-shortcut"}>
            {label}<span className="workspace-chevron" aria-hidden="true" />
          </Link>
        </li>)}</ul>
      </nav>
    </div>
  </div>;
}
