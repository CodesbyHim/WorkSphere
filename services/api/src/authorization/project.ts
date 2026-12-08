import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { hasOrganizationPermission } from "./policy.js";
import { ProjectError } from "../projects/errors.js";

type Db = PrismaClient | Prisma.TransactionClient;
export type ProjectAction = "read" | "write" | "archive";

// Project access is a live conjunction of active tenant membership and an explicit grant.
// Organization ownership and team roster membership alone are insufficient.
export async function authorizeProjectAccess(tx: Db, userId: string, organizationId: string, projectId: string, action: ProjectAction) {
  const membership=await tx.membership.findFirst({where:{organizationId,userId,removedAt:null,organization:{archivedAt:null},user:{disabledAt:null}},select:{id:true,role:true}});
  if(!membership)throw new ProjectError(404,"NOT_FOUND","Resource not found.");
  const project=await tx.project.findFirst({where:{organizationId,id:projectId,archivedAt:null,memberships:{some:{organizationId,memberId:membership.id,endedAt:null,member:{removedAt:null}}}},select:{id:true,organizationId:true,projectKey:true,title:true,createdAt:true}});
  if(!project)throw new ProjectError(404,"NOT_FOUND","Resource not found.");
  if(action==="write"&&(membership.role==="member"||membership.role==="auditor"))throw new ProjectError(403,"FORBIDDEN","Access denied.");
  if(action==="archive"&&!hasOrganizationPermission(membership.role,"projects.archive"))throw new ProjectError(403,"FORBIDDEN","Access denied.");
  return {membership,project};
}
