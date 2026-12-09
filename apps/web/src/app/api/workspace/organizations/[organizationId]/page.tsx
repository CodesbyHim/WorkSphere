"use client";
import { use } from "react";
import { useWorkspace } from "../../workspace-context";
import { OrganizationOverview } from "../../workspace-ui";
export default function OrganizationPage({ params }: { params: Promise<{ organizationId: string }> }) { const { organizationId } = use(params); const { organization } = useWorkspace(); return <OrganizationOverview organizationId={organizationId} role={organization?.id === organizationId ? organization.membership?.role ?? null : null} />; }
