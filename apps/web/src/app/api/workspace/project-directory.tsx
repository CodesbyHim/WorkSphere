import Link from "next/link";
import type { ReactNode } from "react";
import type { Project } from "./workspace-context";

const createdDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export function ProjectDirectory({ organizationId, projects, title, description, loading, error, onRetry, actions }: {
  organizationId: string;
  projects: Project[];
  title: string;
  description: string;
  loading: boolean;
  error?: string;
  onRetry: () => void;
  actions?: ReactNode;
}) {
  return <section id="authorized-projects" aria-labelledby="authorized-projects-title" className="workspace-panel">
    <div className="workspace-panel-heading">
      <div className="min-w-0">
        <h2 id="authorized-projects-title">{title}</h2>
        <p>{description}</p>
      </div>
      {actions}
    </div>
    {error ? <div className="workspace-panel-message">
      <p role="alert" className="text-red-800">{error}</p>
      <button type="button" onClick={onRetry} className="workspace-header-button mt-3">Retry projects</button>
    </div> : loading ? <p role="status" className="workspace-panel-message">Loading authorized projects…</p>
      : projects.length === 0 ? <p className="workspace-panel-message">No authorized projects are available in this organization.</p>
      : <ul className="workspace-project-list">{projects.map(project => <li key={project.id}>
        <Link href={`/api/workspace/organizations/${organizationId}/projects/${project.id}`} className="workspace-project-link">
          <span className="workspace-project-symbol" aria-hidden="true" />
          <span className="min-w-0">
            <span className="workspace-project-title">{project.title}</span>
            <span className="workspace-project-meta"><span translate="no">{project.projectKey}</span>{project.createdAt ? <time dateTime={project.createdAt}>{createdDate.format(new Date(project.createdAt))}</time> : null}</span>
          </span>
          <span className="workspace-chevron" aria-hidden="true" />
        </Link>
      </li>)}</ul>}
  </section>;
}
