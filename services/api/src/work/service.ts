import type { Prisma, PrismaClient, TaskPriority, TaskStatus } from "../generated/prisma/client.js";
import { authorizeProjectAccess } from "../authorization/project.js";
import { ProjectError } from "../projects/errors.js";

type Db = PrismaClient | Prisma.TransactionClient;
const missing = () => new ProjectError(404, "NOT_FOUND", "Resource not found.");
const taskFields = { id:true, organizationId:true, projectId:true, title:true, description:true, status:true, priority:true, version:true, dueOn:true, completedAt:true, parentId:true, milestoneId:true, assigneeId:true, createdAt:true, updatedAt:true } as const;

export type TaskFilters = { status?:TaskStatus; priority?:TaskPriority; assigneeId?:string|null; milestoneId?:string|null; overdue?:boolean; parentId?:string|null };
export function createWorkService(db: PrismaClient) {
  async function lockOrganization(tx: Prisma.TransactionClient, org: string) {
    const rows = await tx.$queryRaw<{id:string}[]>`SELECT id FROM organizations WHERE id=${org}::uuid AND archived_at IS NULL FOR UPDATE`;
    if (!rows.length) throw missing();
  }
  async function writeAccess(tx: Prisma.TransactionClient, user:string, org:string, project:string) {
    const { membership, project: found } = await authorizeProjectAccess(tx,user,org,project,"write");
    return { membership, project:found };
  }
  async function readAccess(tx:Db,user:string,org:string,project:string) { return authorizeProjectAccess(tx,user,org,project,"read"); }
  async function event(tx:Prisma.TransactionClient, org:string, project:string, taskId:string, actor:string, kind:string, acceptedVersion:number, delta:object) {
    const activity=await tx.activity.create({data:{organizationId:org,projectId:project,taskId,actorKind:"member",actorMemberId:actor,kind,acceptedVersion,delta}});
    await tx.outboxEvent.create({data:{organizationId:org,activityId:activity.id,kind,payload:{activityId:activity.id,projectId:project}}});
  }
  return {
    async createMilestone(user:string,org:string,project:string,title:string,dueOn:Date|null) { return db.$transaction(async tx=>{await lockOrganization(tx,org);const {project:p}=await writeAccess(tx,user,org,project);return tx.milestone.create({data:{organizationId:org,projectId:p.id,title,dueOn},select:{id:true,organizationId:true,projectId:true,title:true,dueOn:true,archivedAt:true}});}); },
    async listMilestones(user:string,org:string,project:string,cursor:string|undefined,limit:number) { const {project:p}=await readAccess(db,user,org,project);return db.milestone.findMany({where:{organizationId:org,projectId:p.id,archivedAt:null},orderBy:{id:"asc"},take:limit+1,...(cursor?{skip:1,cursor:{id:cursor}}:{}),select:{id:true,organizationId:true,projectId:true,title:true,dueOn:true,archivedAt:true}}); },
    async getMilestone(user:string,org:string,project:string,id:string) { const {project:p}=await readAccess(db,user,org,project);const row=await db.milestone.findFirst({where:{organizationId:org,projectId:p.id,id,archivedAt:null},select:{id:true,organizationId:true,projectId:true,title:true,dueOn:true,archivedAt:true}});if(!row)throw missing();return row; },
    async updateMilestone(user:string,org:string,project:string,id:string,changes:{title?:string;dueOn?:Date|null}) { return db.$transaction(async tx=>{await lockOrganization(tx,org);const {project:p}=await writeAccess(tx,user,org,project);const old=await tx.milestone.findFirst({where:{organizationId:org,projectId:p.id,id,archivedAt:null},select:{id:true}});if(!old)throw missing();return tx.milestone.update({where:{id},data:{...changes},select:{id:true,organizationId:true,projectId:true,title:true,dueOn:true,archivedAt:true}});}); },
    async createTask(user:string,org:string,project:string,input:{title:string;description:string;status:TaskStatus;priority:TaskPriority;dueOn:Date|null;milestoneId:string|null;assigneeId:string|null;parentId:string|null}) { return db.$transaction(async tx=>{await lockOrganization(tx,org);const {membership,project:p}=await writeAccess(tx,user,org,project);
      if(input.milestoneId&&!await tx.milestone.findFirst({where:{organizationId:org,projectId:p.id,id:input.milestoneId,archivedAt:null},select:{id:true}}))throw missing();
      if(input.parentId){const parent=await tx.task.findFirst({where:{organizationId:org,projectId:p.id,id:input.parentId,archivedAt:null},select:{id:true,parentId:true}});if(!parent)throw missing();if(parent.parentId)throw new ProjectError(400,"INVALID_BODY","Subtasks cannot have subtasks.");}
      if(input.assigneeId){const eligible=await tx.projectMembership.findFirst({where:{organizationId:org,projectId:p.id,memberId:input.assigneeId,endedAt:null,member:{removedAt:null,role:{in:["owner","manager","member"]},user:{disabledAt:null}}},select:{memberId:true}});if(!eligible)throw new ProjectError(400,"INVALID_BODY","Assignee is not an active eligible project member.");}
      const row=await tx.task.create({data:{organizationId:org,projectId:p.id,title:input.title,description:input.description,status:input.status,priority:input.priority,dueOn:input.dueOn,milestoneId:input.milestoneId,assigneeId:input.assigneeId,parentId:input.parentId,...(input.status==="DONE"?{completedAt:new Date()}: {})},select:taskFields});
      await event(tx,org,p.id,row.id,membership.id,"task.created",row.version,{taskId:row.id,parentId:row.parentId,milestoneId:row.milestoneId,assigneeId:row.assigneeId,status:row.status,priority:row.priority});return row;
    }); },
    async listTasks(user:string,org:string,project:string,cursor:string|undefined,limit:number,filters:TaskFilters) { const {project:p}=await readAccess(db,user,org,project);const today=new Date();today.setUTCHours(0,0,0,0);const where:Prisma.TaskWhereInput={organizationId:org,projectId:p.id,archivedAt:null,...(filters.status?{status:filters.status}:{}),...(filters.priority?{priority:filters.priority}:{}),...(filters.assigneeId!==undefined?{assigneeId:filters.assigneeId}:{}),...(filters.milestoneId!==undefined?{milestoneId:filters.milestoneId}:{}),...(filters.parentId!==undefined?{parentId:filters.parentId}:{}),...(filters.overdue===true?{dueOn:{lt:today},completedAt:null}:filters.overdue===false?{OR:[{dueOn:null},{dueOn:{gte:today}},{completedAt:{not:null}}]}:{})};return db.task.findMany({where,orderBy:{id:"asc"},take:limit+1,...(cursor?{skip:1,cursor:{id:cursor}}:{}),select:taskFields}); },
    async getTask(user:string,org:string,project:string,id:string) { const {project:p}=await readAccess(db,user,org,project);const row=await db.task.findFirst({where:{organizationId:org,projectId:p.id,id,archivedAt:null},select:taskFields});if(!row)throw missing();return row; },
  };
}
