"use client";
import { use } from "react";
import { ProjectAdministration } from "../../../project-administration";
export default function ProjectAdministrationRoute({ params }: { params: Promise<{ organizationId: string }> }) {
  const { organizationId } = use(params);
  return <ProjectAdministration organizationId={organizationId} />;
}
