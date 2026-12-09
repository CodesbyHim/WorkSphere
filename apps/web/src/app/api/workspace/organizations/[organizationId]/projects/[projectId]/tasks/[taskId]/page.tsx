"use client";
import { TaskPage } from "../../../../../../workspace-ui";
import { use } from "react";
export default function TaskRoute({ params }: { params: Promise<{ organizationId: string; projectId: string; taskId: string }> }) { const value = use(params); return <TaskPage organizationId={value.organizationId} projectId={value.projectId} taskId={value.taskId} />; }
