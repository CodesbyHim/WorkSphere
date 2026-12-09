"use client";
import { use } from "react";
import { TaskPage } from "../../../../../../task-page";
import { useWorkspace } from "../../../../../../workspace-context";

export default function TaskRoute({ params }: { params: Promise<{ organizationId: string; projectId: string; taskId: string }> }) {
  const scope = use(params);
  const { organizations } = useWorkspace();
  const membership = organizations.find(({ id }) => id === scope.organizationId)?.membership ?? null;
  return <TaskPage {...scope} membership={membership} />;
}
