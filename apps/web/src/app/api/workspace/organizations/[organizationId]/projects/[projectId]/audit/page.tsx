"use client";
import { use } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/auth-client";
import type { Project } from "../../../../../workspace-context";
import { useWorkspace } from "../../../../../workspace-context";
import { useWorkspaceQuerySession, workspaceKeys } from "../../../../../workspace-query";
import { AuditHistory } from "../../../../../audit-history";
export default function ProjectAuditRoute({params}:{params:Promise<{organizationId:string;projectId:string}>}) {
  const {organizationId,projectId}=use(params); const session=useWorkspaceQuerySession(); const {organization}=useWorkspace();
  const role=organization?.id===organizationId?organization.membership?.role??null:null;
  const key=workspaceKeys.project(session,organizationId,projectId);
  const query=useQuery({queryKey:[...key,"detail"],enabled:Boolean(role),queryFn:({signal})=>apiRequest<{project:Project}>(`organizations/${organizationId}/projects/${projectId}`,"GET",undefined,{signal}),gcTime:0});
  if(query.isError) return <section role="alert"><h1 className="text-2xl font-semibold">Audit history unavailable</h1><p className="mt-2">This project is no longer available to your membership.</p></section>;
  if(!organization||organization.id!==organizationId||!query.data?.project) return <p role="status">Verifying project access…</p>;
  return <AuditHistory organizationId={organizationId} projectId={projectId} role={role} organizationName={organization.name} projectName={query.data.project.title}/>;
}
