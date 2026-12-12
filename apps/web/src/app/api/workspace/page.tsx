"use client";

import Link from "next/link";
import { useWorkspace } from "./workspace-context";

export default function WorkspacePage() {
  const { organization, organizations, projects, loading, projectsLoading, error, projectsError, refresh } = useWorkspace();
  if (loading) return <section role="status" className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-10">Loading your workspace…</section>;
  if (error) return <section role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-6 sm:p-10"><h1 className="text-xl font-semibold text-red-950">Workspace unavailable</h1><p className="mt-2 text-red-800">{error}</p><button type="button" onClick={refresh} className="mt-5 rounded-lg border border-red-300 px-4 py-2 font-medium text-red-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700">Try again</button></section>;
  if (!organization && projectsError) return <section className="rounded-2xl border border-red-200 bg-red-50 p-6 sm:p-10"><p role="alert" className="text-red-800">{projectsError}</p><button type="button" onClick={refresh} className="mt-5 rounded-lg border border-red-300 px-4 py-2 font-medium text-red-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700">Try again</button></section>;
  if (!organizations.length) return <section id="organization-overview" className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-10">
    <h1 className="text-2xl font-semibold">Welcome to WorkSphere</h1>
    <p className="mt-3 text-stone-700">You do not currently belong to an organization.</p>
    <Link href="/api/workspace/new-organization" className="mt-5 inline-block rounded-lg bg-teal-800 px-4 py-2 font-medium text-white">Create your first organization</Link>
  </section>;
  return <div className="space-y-6">
    <section id="organization-overview" className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8"><p className="text-sm font-medium uppercase tracking-wide text-teal-800">Current organization</p><h1 className="mt-2 text-2xl font-semibold">Welcome to {organization?.name}</h1><p className="mt-3 text-stone-700">You are viewing only data authorized for your active membership.</p><div className="mt-5 flex flex-wrap gap-3 text-sm"><span className="rounded-full bg-stone-100 px-3 py-1.5">Role: {organization?.membership?.role ?? "Unavailable"}</span><span className="rounded-full bg-stone-100 px-3 py-1.5">{projects.length} authorized project{projects.length === 1 ? "" : "s"}</span></div></section>
    <section id="authorized-projects" className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm sm:p-8"><div className="flex items-center justify-between gap-4"><div><h2 className="text-xl font-semibold">Authorized projects</h2><p className="mt-1 text-sm text-stone-600">Projects are returned by the backend using your active organization membership and explicit project grants.</p></div></div>
      {projectsLoading && <p role="status" className="mt-6 text-stone-600">Loading authorized projects…</p>}
      {projectsError && <p role="alert" className="mt-6 text-red-700">{projectsError}</p>}
      {!projectsLoading && !projectsError && !projects.length && <p className="mt-6 rounded-lg bg-stone-50 p-4 text-stone-700">No authorized projects are available in this organization.</p>}
      {!projectsLoading && !projectsError && projects.length > 0 && <ul className="mt-6 grid gap-3 sm:grid-cols-2">{projects.map((project) => <li key={project.id} className="rounded-xl border border-stone-200 p-4"><p className="text-xs font-semibold uppercase tracking-wide text-teal-800">{project.projectKey}</p><h3 className="mt-1 font-semibold"><a className="text-teal-900 underline" href={`/api/workspace/organizations/${organization?.id}/projects/${project.id}`}>{project.title}</a></h3><p className="mt-2 text-sm text-stone-600">Project access is active for this organization.</p></li>)}</ul>}
    </section>
  </div>;
}
