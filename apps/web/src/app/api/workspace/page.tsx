"use client";

import Link from "next/link";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { OwnerGettingStarted } from "./owner-getting-started";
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
  if (!organizations.length) return <section id="organization-overview" className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-10">
    <h1 className="text-2xl font-semibold">Welcome to WorkSphere</h1>
    <p className="mt-3 text-stone-700">You do not currently belong to an organization.</p>
    {platformAdmin && <Link href="/api/workspace/platform" className="mt-5 block text-teal-900 underline">Platform administration</Link>}
    <Link href={first ? "/api/workspace/new-organization?first=1" : "/api/workspace/new-organization"} className="mt-5 inline-block rounded-lg bg-teal-800 px-4 py-2 font-medium text-white">Create your first organization</Link>
  </section>;
  const role = organization?.membership?.role;
  const workspaceTitle = role === "owner" ? "Organization administration" : role === "manager" ? "Project manager workspace" : role === "member" ? "My work" : "Auditor workspace";
  const description = role === "owner"
    ? "Manage this organization and its teams. Project content remains available only where you have an explicit project grant."
    : role === "manager" ? "Work across projects explicitly granted to you, with the project tools available to managers."
    : role === "member" ? "Start with your authorized projects and assigned work. Task actions follow your existing assignment permissions."
    : "Read project information and activity for projects explicitly granted to you. This workspace is read-only.";
  const primaryLinks = role === "owner" ? [
    ["Organization settings", "settings"], ["Membership administration", "members"], ["Invitations", "invitations"], ["Create a project", "projects/new"],
    ["Project administration", "project-administration"], ["Organization audit history", "audit"], ["Teams", "teams"],
  ] : role === "manager" ? [["Authorized projects", "#authorized-projects"], ["Teams", "teams"]]
    : role === "member" ? [["Assigned work", "#authorized-projects"], ["Authorized projects", "#authorized-projects"], ["Teams", "teams"]]
      : [["Read-only projects", "#authorized-projects"], ["Teams", "teams"]];
  return <div className="space-y-6">
    <section id="organization-overview" className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8"><p className="text-sm font-medium uppercase tracking-wide text-teal-800">{workspaceTitle}</p><h1 className="mt-2 text-2xl font-semibold">Welcome to {organization?.name}</h1><p className="mt-3 max-w-3xl text-stone-700">{description}</p><div className="mt-5 flex flex-wrap gap-3 text-sm"><span className="rounded-full bg-stone-100 px-3 py-1.5">Organization role: {role ?? "Unavailable"}</span><span className="rounded-full bg-stone-100 px-3 py-1.5">{projects.length} authorized project{projects.length === 1 ? "" : "s"}</span></div>
      <nav aria-label={`${role ?? "Organization"} workspace actions`} className="mt-6 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{primaryLinks.map(([label, path]) => <Link key={label} href={path.startsWith("#") ? path : `/api/workspace/organizations/${organization?.id}/${path}`} className="rounded-lg border border-stone-200 px-4 py-3 font-medium text-teal-900 hover:bg-stone-50 focus-visible:outline-2 focus-visible:outline-teal-700">{label}</Link>)}</nav></section>
    {role === "owner" && organization && <OwnerGettingStarted organizationId={organization.id} />}
    <section id="authorized-projects" className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8"><div className="flex items-center justify-between gap-4"><div><h2 className="text-xl font-semibold">{role === "member" ? "Assigned work and authorized projects" : role === "auditor" ? "Read-only authorized projects" : "Authorized projects"}</h2><p className="mt-1 text-sm text-stone-600">{role === "owner" ? "Project content is listed only when your account has an explicit project grant. Organization administration does not grant project access." : "Projects are returned by the backend using your active organization membership and explicit project grants."}</p></div></div>
      {projectsLoading && <p role="status" className="mt-6 text-stone-600">Loading authorized projects…</p>}
      {projectsError && <p role="alert" className="mt-6 text-red-700">{projectsError}</p>}
      {!projectsLoading && !projectsError && !projects.length && <p className="mt-6 rounded-lg bg-stone-50 p-4 text-stone-700">No authorized projects are available in this organization.</p>}
      {!projectsLoading && !projectsError && projects.length > 0 && <ul className="mt-6 grid gap-3 sm:grid-cols-2">{projects.map((project) => <li key={project.id} className="rounded-xl border border-stone-200 p-4"><p className="text-xs font-semibold uppercase tracking-wide text-teal-800">{project.projectKey}</p><h3 className="mt-1 font-semibold"><Link className="text-teal-900 underline" href={`/api/workspace/organizations/${organization?.id}/projects/${project.id}`}>{project.title}</Link></h3><p className="mt-2 text-sm text-stone-600">Project access is active for this organization.</p>{role === "member" && <Link className="mt-3 inline-block text-sm font-medium text-teal-900 underline" href={`/api/workspace/organizations/${organization?.id}/projects/${project.id}`}>Open assigned work and task filters</Link>}</li>)}</ul>}
    </section>
  </div>;
}
