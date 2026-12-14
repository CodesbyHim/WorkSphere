"use client";
import { use } from "react";
import { useQuery } from "@tanstack/react-query";
import { organizationDetails } from "../../../organization-queries";
import { useWorkspaceQuerySession } from "../../../workspace-query";
import { AuditHistory } from "../../../audit-history";
export default function OrganizationAuditRoute({params}:{params:Promise<{organizationId:string}>}) {
  const {organizationId}=use(params); const session=useWorkspaceQuerySession();
  const query=useQuery(organizationDetails(session,organizationId)); const organization=query.data;
  if(query.isError) return <section role="alert"><h1 className="text-2xl font-semibold">Audit history unavailable</h1><p className="mt-2">This organization is no longer available.</p></section>;
  if(!organization) return <p role="status">Verifying organization access…</p>;
  return <AuditHistory organizationId={organizationId} role={organization.membership.role} organizationName={organization.name}/>;
}
