"use client";
import { use } from "react";
import { AssignedTasks } from "../../../role-dashboard";

export default function MyTasksPage({ params }: { params: Promise<{ organizationId: string }> }) {
  const { organizationId } = use(params);
  return <div className="workspace-page-stack"><h1 className="workspace-title">My tasks</h1>
    <AssignedTasks key={organizationId} organizationId={organizationId} /></div>;
}
