"use client";
import { use } from "react";
import { useWorkspace } from "../../../../workspace-context";
import { ProjectPage } from "../../../../workspace-ui";
export default function ProjectRoute({ params }: { params: Promise<{ organizationId: string; projectId: string }> }) { const { organizationId, projectId } = use(params); const { organization } = useWorkspace(); return <ProjectPage organizationId={organizationId} projectId={projectId} role={organization?.id === organizationId ? organization.membership?.role ?? null : null} />; }
