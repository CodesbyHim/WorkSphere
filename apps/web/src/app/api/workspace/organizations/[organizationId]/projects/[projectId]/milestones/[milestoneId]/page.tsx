"use client";

import { use } from "react";
import { MilestonePage } from "../../../../../../project-milestones";
import { useWorkspace } from "../../../../../../workspace-context";

export default function MilestoneRoute({ params }: {
  params: Promise<{ organizationId: string; projectId: string; milestoneId: string }>;
}) {
  const { organizationId, projectId, milestoneId } = use(params);
  const { organization } = useWorkspace();
  const role = organization?.id === organizationId ? organization.membership?.role ?? null : null;
  const base = `organizations/${organizationId}/projects/${projectId}`;
  return <MilestonePage key={`${base}/${milestoneId}`} base={base} milestoneId={milestoneId} role={role} />;
}
