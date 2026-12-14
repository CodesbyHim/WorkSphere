"use client";

import { use } from "react";
import { NewTaskPage } from "../../../../../../../../workspace-ui";
import { useWorkspace } from "../../../../../../../../workspace-context";

export default function NewSubtaskRoute({ params }: {
  params: Promise<{ organizationId: string; projectId: string; taskId: string }>;
}) {
  const { organizationId, projectId, taskId } = use(params);
  const { organization } = useWorkspace();
  const role = organization?.id === organizationId ? organization.membership?.role ?? null : null;
  return <NewTaskPage organizationId={organizationId} projectId={projectId} parentId={taskId} role={role} />;
}
