import type { Prisma, PrismaClient, TaskStatus } from "../generated/prisma/client.js";
import { authorizeProjectAccess } from "../authorization/project.js";
import { ProjectError } from "../projects/errors.js";

const missing = () => new ProjectError(404, "NOT_FOUND", "Resource not found.");
const conflict = () => new ProjectError(409, "CONFLICT", "A rule for this transition and recipient policy already exists.");
const fields = { id:true, projectId:true, fromStatus:true, toStatus:true, recipientPolicy:true, enabled:true, createdAt:true, updatedAt:true } as const;
export type RuleChanges = { fromStatus?:TaskStatus; toStatus?:TaskStatus; enabled?:boolean };

export function createWorkflowService(db:PrismaClient) {
  async function lock(tx:Prisma.TransactionClient, org:string) {
    const rows=await tx.$queryRaw<{id:string}[]>`SELECT id FROM organizations WHERE id=${org}::uuid AND archived_at IS NULL FOR UPDATE`;
    if(!rows.length)throw missing();
  }
  async function audit(tx:Prisma.TransactionClient,org:string,actor:string,requestId:string,action:string,id:string,detail:object) {
    await tx.auditEvent.create({data:{organizationId:org,actorKind:"member",actorMemberId:actor,requestId,action,subjectType:"workflow_rule",subjectKey:id,detail}});
  }
  return {
    async list(user:string,org:string,project:string,cursor:string|undefined,limit:number) {
      await authorizeProjectAccess(db,user,org,project,"read");
      if(cursor&&!await db.workflowRule.findFirst({where:{organizationId:org,projectId:project,id:cursor},select:{id:true}}))throw missing();
      return db.workflowRule.findMany({where:{organizationId:org,projectId:project,...(cursor?{id:{gt:cursor}}:{})},orderBy:{id:"asc"},take:limit+1,select:fields});
    },
    async create(user:string,org:string,project:string,fromStatus:TaskStatus,toStatus:TaskStatus,enabled:boolean,requestId:string) {
      try{return await db.$transaction(async tx=>{
        await lock(tx,org);
        const {membership}=await authorizeProjectAccess(tx,user,org,project,"write");
        const row=await tx.workflowRule.create({data:{organizationId:org,projectId:project,fromStatus,toStatus,recipientPolicy:"assignee",enabled},select:fields});
        await audit(tx,org,membership.id,requestId,"workflow_rule.created",row.id,{projectId:project,fromStatus,toStatus,recipientPolicy:"assignee",enabled});
        return row;
      });}catch(e){if((e as {code?:string}).code==="P2002")throw conflict();throw e;}
    },
    async update(user:string,org:string,project:string,id:string,changes:RuleChanges,requestId:string) {
      try{return await db.$transaction(async tx=>{
        await lock(tx,org);
        const {membership}=await authorizeProjectAccess(tx,user,org,project,"write");
        const old=await tx.workflowRule.findFirst({where:{organizationId:org,projectId:project,id},select:fields});
        if(!old)throw missing();
        const fromStatus=changes.fromStatus??old.fromStatus,toStatus=changes.toStatus??old.toStatus;
        if(fromStatus===toStatus)throw new ProjectError(400,"INVALID_BODY","Request body is invalid.");
        const changed=Object.entries(changes).filter(([key,value])=>value!==old[key as keyof typeof old]);
        if(!changed.length)return old;
        const row=await tx.workflowRule.update({where:{id},data:{...changes},select:fields});
        await audit(tx,org,membership.id,requestId,"workflow_rule.updated",id,{projectId:project,changes:Object.fromEntries(changed)});
        return row;
      });}catch(e){if((e as {code?:string}).code==="P2002")throw conflict();throw e;}
    },
  };
}
