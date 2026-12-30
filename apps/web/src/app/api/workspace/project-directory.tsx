import Link from "next/link";
import { useState, type ReactNode } from "react";
import type { Project } from "./workspace-context";
import { WorkspaceBadge, WorkspaceIcon } from "./workspace-primitives";

const createdDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export function ProjectDirectory({ organizationId, projects, title, description, loading, error, onRetry, actions, accessLabel = "Access granted" }: {
  organizationId: string;
  projects: Project[];
  title: string;
  description?: string;
  loading: boolean;
  error?: string;
  onRetry: () => void;
  actions?: ReactNode;
  accessLabel?: string;
}) {
  const [search, setSearch] = useState("");
  const needle = search.trim().toLocaleLowerCase();
  const matches = projects.filter(project => [project.title, project.projectKey].some(value => value.toLocaleLowerCase().includes(needle)));
  return <section id="authorized-projects" aria-labelledby="authorized-projects-title" className="workspace-panel">
    <div className="workspace-panel-heading">
      <div className="min-w-0">
        <h2 id="authorized-projects-title">{title}</h2>
        {description && <p>{description}</p>}
      </div>
      {actions}
    </div>
    {!loading && !error && projects.length > 0 && <div className="workspace-directory-toolbar">
      <label className="workspace-search">
        <span className="sr-only">Search listed projects</span>
        <WorkspaceIcon name="search" size={17} />
        <input type="search" className="workspace-input" placeholder="Search projects…" value={search} onChange={event => setSearch(event.target.value)} />
      </label>
      <p role="status">{matches.length} {matches.length === 1 ? "project" : "projects"} shown</p>
    </div>}
    {error ? <div className="workspace-panel-message">
      <p role="alert" className="text-red-800">{error}</p>
      <button type="button" onClick={onRetry} className="workspace-header-button mt-3">Retry projects</button>
    </div> : loading ? <p role="status" className="workspace-panel-message">Loading authorized projects…</p>
      : projects.length === 0 ? <p className="workspace-panel-message">No authorized projects are available in this organization.</p>
      : matches.length === 0 ? <p className="workspace-panel-message">No listed projects match your search.</p>
      : <ul className="workspace-project-list">{matches.map(project => <li key={project.id}>
        <Link href={`/api/workspace/organizations/${organizationId}/projects/${project.id}`} className="workspace-project-link">
          <span className="workspace-project-symbol"><WorkspaceIcon name="projects" size={21} /></span>
          <span className="min-w-0">
            <span className="workspace-project-title">{project.title}</span>
            <span className="workspace-project-meta"><span translate="no">{project.projectKey}</span>{project.createdAt ? <time dateTime={project.createdAt}>{createdDate.format(new Date(project.createdAt))}</time> : null}<WorkspaceBadge tone="success">{accessLabel}</WorkspaceBadge></span>
          </span>
          <WorkspaceIcon name="arrow" size={17} />
        </Link>
      </li>)}</ul>}
  </section>;
}
