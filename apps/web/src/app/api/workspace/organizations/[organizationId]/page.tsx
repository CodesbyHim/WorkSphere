"use client";
import { use } from "react";
import { OrganizationOverview } from "../../workspace-ui";
export default function OrganizationPage({ params }: { params: Promise<{ organizationId: string }> }) {
  const { organizationId } = use(params);
  return <OrganizationOverview organizationId={organizationId} />;
}
