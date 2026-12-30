import Link from "next/link";
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { WorkspaceBadge, WorkspaceIcon } from "./workspace-primitives";
import { organizationProjects } from "./organization-queries";
import { useWorkspaceQuerySession } from "./workspace-query";
import { DirectoryPages, useDirectoryFilters } from "./directory-controls";

import { localDate } from "./work-dates";

export function ProjectDirectory({ organizationId, title, description, actions, accessLabel = "Access granted" }: {
  organizationId: string; title: string; description?: string; actions?: ReactNode; accessLabel?: string;
}) {
  const session = useWorkspaceQuerySession();
  const directory = useDirectoryFilters();
  const query = useQuery(organizationProjects(session, organizationId, directory.filters.search, directory.cursor));
  const projects = query.data?.data ?? [];
  return <section id="authorized-projects" aria-labelledby="authorized-projects-title" className="workspace-panel">
    <div className="workspace-panel-heading">
      <div className="min-w-0">
        <h2 id="authorized-projects-title">{title}</h2>
        {description && <p>{description}</p>}
      </div>
      {actions}
    </div>
    <div className="workspace-directory-toolbar">
      <label className="workspace-search">
        <span className="sr-only">Search listed projects</span>
        <WorkspaceIcon name="search" size={17} />
        <input type="search" className="workspace-input" placeholder="Search projects…" maxLength={120} value={directory.search} onChange={event => directory.setSearch(event.target.value)} />
      </label>
      <p role="status">{projects.length} {projects.length === 1 ? "project" : "projects"} shown</p>
    </div>
    {query.isError ? <div className="workspace-panel-message">
      <p role="alert" className="text-red-800">Could not load authorized projects.</p>
      <button type="button" onClick={() => void query.refetch()} className="workspace-header-button mt-3">Retry projects</button>
    </div> : query.isPending ? <p role="status" className="workspace-panel-message">Loading authorized projects…</p>
      : !directory.filters.search && projects.length === 0 ? <p className="workspace-panel-message">No authorized projects are available in this organization.</p>
      : projects.length === 0 ? <p className="workspace-panel-message">No listed projects match your search.</p>
      : <ul className="workspace-project-list">{projects.map(project => <li key={project.id}>
        <Link prefetch={false} href={`/api/workspace/organizations/${organizationId}/projects/${project.id}`} className="workspace-project-link">
          <span className="workspace-project-symbol"><WorkspaceIcon name="projects" size={21} /></span>
          <span className="min-w-0">
            <span className="workspace-project-title">{project.title}</span>
            <span className="workspace-project-meta"><span translate="no">{project.projectKey}</span>{project.createdAt ? <time dateTime={project.createdAt}>{localDate(project.createdAt)}</time> : null}<WorkspaceBadge tone="success">{accessLabel}</WorkspaceBadge></span>
          </span>
          <WorkspaceIcon name="arrow" size={17} />
        </Link>
      </li>)}</ul>}
    <DirectoryPages directory={directory} nextCursor={query.data?.nextCursor} label="Project pages" />
  </section>;
}
