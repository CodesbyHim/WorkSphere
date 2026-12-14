"use client";

import { use } from "react";
import { NewTaskPage } from "../../../../../../workspace-ui";
import { useWorkspace } from "../../../../../../workspace-context";

export default function NewTaskRoute({ params }: { params: Promise<{ organizationId: string; projectId: string }> }) {
  const { organizationId, projectId } = use(params);
  const { organization } = useWorkspace();
  const role = organization?.id === organizationId ? organization.membership?.role ?? null : null;
  return <NewTaskPage organizationId={organizationId} projectId={projectId} role={role} />;
}
