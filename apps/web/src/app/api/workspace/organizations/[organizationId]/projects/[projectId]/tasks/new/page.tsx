"use client";
import { NewTaskPage } from "../../../../../../workspace-ui";
import { use } from "react";
export default function NewTaskRoute({ params }: { params: Promise<{ organizationId: string; projectId: string }> }) { const value = use(params); return <NewTaskPage organizationId={value.organizationId} projectId={value.projectId} />; }
