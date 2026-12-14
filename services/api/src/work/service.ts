import type { Prisma, PrismaClient, TaskPriority, TaskStatus } from "../generated/prisma/client.js";
import { lockMemberAccounts } from "../authorization/organization.js";
import { authorizeProjectAccess } from "../authorization/project.js";
import type { Invalidation } from "../realtime/transport.js";
import { ProjectError } from "../projects/errors.js";

type Db = PrismaClient | Prisma.TransactionClient;
const missing = () => new ProjectError(404, "NOT_FOUND", "Resource not found.");
const taskFields = { id:true, organizationId:true, projectId:true, title:true, description:true, status:true, priority:true, version:true, dueOn:true, completedAt:true, parentId:true, milestoneId:true, assigneeId:true, createdAt:true, updatedAt:true } as const;

const taskSummary = { ...taskFields, assignee: { select: { member: { select: {
  user: { select: { displayName: true } },
} } } } } as const;

const milestoneFields = { id: true, organizationId: true, projectId: true, title: true, dueOn: true, archivedAt: true } as const;

export type TaskFilters = { status?:TaskStatus; priority?:TaskPriority; assigneeId?:string|null; milestoneId?:string|null; overdue?:boolean; parentId?:string|null };
export type TaskChanges = { title?:string; description?:string; status?:TaskStatus; priority?:TaskPriority; dueOn?:Date|null; milestoneId?:string|null; assigneeId?:string|null };
const conflict = () => new ProjectError(409, "CONFLICT", "Task has changed. Reload it and reconcile your draft.");
export function createWorkService(db: PrismaClient, publish?: (event: Invalidation) => void) {
  async function lockOrganization(tx: Prisma.TransactionClient, org: string) {
    const rows = await tx.$queryRaw<{id:string}[]>`SELECT id FROM organizations WHERE id=${org}::uuid AND archived_at IS NULL FOR UPDATE`;
    if (!rows.length) throw missing();
  }
  async function writeAccess(tx: Db, user:string, org:string, project:string) {
    const { membership, project: found } = await authorizeProjectAccess(tx,user,org,project,"write");
    return { membership, project:found };
  }
  async function readAccess(tx:Db,user:string,org:string,project:string) { return authorizeProjectAccess(tx,user,org,project,"read"); }
  async function editAccess(tx:Db,user:string,org:string,project:string,id:string,changes:TaskChanges) {
    const {membership}=await readAccess(tx,user,org,project);
    const task=await tx.task.findFirst({where:{organizationId:org,projectId:project,id,archivedAt:null},select:taskSummary});
    if(!task)throw missing();
    if(membership.role==="auditor" || (membership.role==="member" &&
      (task.assigneeId!==membership.id || Object.keys(changes).some(key=>key!=="status")))) {
      throw new ProjectError(403,"FORBIDDEN","Access denied.");
    }
    return {membership,task};
  }
  async function requireEligibleAssignee(tx:Prisma.TransactionClient,org:string,project:string,memberId:string) {
    const eligible=await tx.projectMembership.findFirst({
      where:{organizationId:org,projectId:project,memberId,endedAt:null,
        member:{removedAt:null,role:{in:["owner","manager","member"]},user:{disabledAt:null}}},
      select:{memberId:true},
    });
    if(!eligible)throw new ProjectError(400,"INVALID_BODY","Assignee is not an active eligible project member.");
  }
  async function event(tx:Prisma.TransactionClient, org:string, project:string, taskId:string, actor:string, kind:string, acceptedVersion:number, delta:object) {
    const activity=await tx.activity.create({data:{organizationId:org,projectId:project,taskId,actorKind:"member",actorMemberId:actor,kind,acceptedVersion,delta}});
    return tx.outboxEvent.create({data:{organizationId:org,activityId:activity.id,kind,payload:{activityId:activity.id,projectId:project}}});
  }
  return {
    async listActivity(user:string,org:string,project:string,id:string,cursor:string|undefined,limit:number) {
      await readAccess(db,user,org,project);
      if(!await db.task.findFirst({where:{organizationId:org,projectId:project,id,archivedAt:null},select:{id:true}}))throw missing();
      const where={organizationId:org,projectId:project,taskId:id};
      // Resolve cursors within the authorized task; never use an unrelated global row.
      const anchor=cursor?await db.activity.findFirst({where:{...where,id:cursor},select:{occurredAt:true,id:true}}):null;
      if(cursor&&!anchor)throw missing();
      const rows=await db.activity.findMany({where:{...where,...(anchor?{OR:[{occurredAt:{gt:anchor.occurredAt}},{occurredAt:anchor.occurredAt,id:{gt:anchor.id}}]}:{})},orderBy:[{occurredAt:"asc"},{id:"asc"}],take:limit+1,
        select:{id:true,kind:true,occurredAt:true,acceptedVersion:true,delta:true,actorKind:true,
          actorMember:{select:{removedAt:true,user:{select:{displayName:true,disabledAt:true}}}}}});
      const allowed=new Set(["title","description","status","priority","dueOn","completedAt","milestoneId","assigneeId","parentId"]);
      return rows.map(({actorMember,delta,...row})=>({...row,
        actor:actorMember&&!actorMember.removedAt&&!actorMember.user.disabledAt?{displayName:actorMember.user.displayName}:null,
        delta:Object.fromEntries(Object.entries(delta as Record<string,unknown>).filter(([key])=>allowed.has(key)))}));
    },
    async createMilestone(user: string, org: string, project: string, title: string, dueOn: Date | null, requestId = "milestone-service") {
      const milestone = await db.$transaction(async tx => {
        await lockOrganization(tx, org);
        const { project: p, membership } = await writeAccess(tx, user, org, project);
        const row = await tx.milestone.create({ data: { organizationId: org, projectId: p.id, title, dueOn }, select: milestoneFields });
        await tx.auditEvent.create({ data: { organizationId: org, actorKind: "member", actorMemberId: membership.id,
          requestId, action: "milestone.created", subjectType: "milestone", subjectKey: row.id, detail: { projectId: p.id } } });
        return row;
      });
      publish?.({ version: 1, type: "milestones.changed", organizationId: org, projectId: project });
      return milestone;
    },
    async listMilestones(user: string, org: string, project: string, after: string | undefined, limit: number) {
      const { project: p } = await readAccess(db, user, org, project);
      return db.milestone.findMany({
        where: { organizationId: org, projectId: p.id, archivedAt: null, id: after ? { gt: after } : undefined },
        orderBy: { id: "asc" }, take: limit + 1, select: milestoneFields,
      });
    },
    async getMilestone(user: string, org: string, project: string, id: string) {
      const { project: p } = await readAccess(db, user, org, project);
      const row = await db.milestone.findFirst({
        where: { organizationId: org, projectId: p.id, id, archivedAt: null }, select: milestoneFields,
      });
      if (!row) throw missing();
      return row;
    },
    async updateMilestone(user: string, org: string, project: string, id: string, changes: { title?: string; dueOn?: Date | null }, requestId = "milestone-service") {
      const milestone = await db.$transaction(async tx => {
        await lockOrganization(tx, org);
        const { project: p, membership } = await writeAccess(tx, user, org, project);
        const old = await tx.milestone.findFirst({
          where: { organizationId: org, projectId: p.id, id, archivedAt: null }, select: { id: true },
        });
        if (!old) throw missing();
        const row = await tx.milestone.update({ where: { id: old.id }, data: changes, select: milestoneFields });
        await tx.auditEvent.create({ data: { organizationId: org, actorKind: "member", actorMemberId: membership.id,
          requestId, action: "milestone.updated", subjectType: "milestone", subjectKey: row.id,
          detail: { projectId: p.id, changedFields: Object.keys(changes).filter(key => key === "title" || key === "dueOn") } } });
        return row;
      });
      publish?.({ version: 1, type: "milestones.changed", organizationId: org, projectId: project });
      return milestone;
    },
    async createTask(user:string,org:string,project:string,input:{title:string;description:string;status:TaskStatus;priority:TaskPriority;dueOn:Date|null;milestoneId:string|null;assigneeId:string|null;parentId:string|null}) { const initial=await writeAccess(db,user,org,project);const created=await db.$transaction(async tx=>{await lockOrganization(tx,org);
      await lockMemberAccounts(tx,org,initial.membership.id,input.assigneeId ?? undefined);
      const {membership,project:p}=await writeAccess(tx,user,org,project);
      if(input.milestoneId&&!await tx.milestone.findFirst({where:{organizationId:org,projectId:p.id,id:input.milestoneId,archivedAt:null},select:{id:true}}))throw missing();
      if(input.parentId){const parent=await tx.task.findFirst({where:{organizationId:org,projectId:p.id,id:input.parentId,archivedAt:null},select:{id:true,parentId:true}});if(!parent)throw missing();if(parent.parentId)throw new ProjectError(400,"INVALID_BODY","Subtasks cannot have subtasks.");}
      if(input.assigneeId)await requireEligibleAssignee(tx,org,p.id,input.assigneeId);
      const completedAt=input.status==="DONE"
        ? (await tx.$queryRaw<{instant:Date}[]>`SELECT clock_timestamp() AS instant`)[0].instant
        : undefined;
      const row=await tx.task.create({data:{organizationId:org,projectId:p.id,title:input.title,description:input.description,status:input.status,priority:input.priority,dueOn:input.dueOn,milestoneId:input.milestoneId,assigneeId:input.assigneeId,parentId:input.parentId,
        ...(completedAt?{createdAt:completedAt,updatedAt:completedAt,completedAt}: {})},select:taskSummary});
      await event(tx,org,p.id,row.id,membership.id,"task.created",row.version,{taskId:row.id,parentId:row.parentId,milestoneId:row.milestoneId,assigneeId:row.assigneeId,status:row.status,priority:row.priority});return row;
    }); publish?.({version:1,type:"tasks.changed",organizationId:org,projectId:project,taskId:created.id});return created; },
    async listTasks(user: string, org: string, project: string, after: string | undefined, limit: number, filters: TaskFilters) {
      const { project: p } = await readAccess(db, user, org, project);
      const today = new Date();
      today.setUTCHours(0, 0, 0, 0);
      const where: Prisma.TaskWhereInput = {
        organizationId: org, projectId: p.id, archivedAt: null, id: after ? { gt: after } : undefined,
        status: filters.status, priority: filters.priority, assigneeId: filters.assigneeId,
        milestoneId: filters.milestoneId, parentId: filters.parentId,
        ...(filters.overdue === true ? { dueOn: { lt: today }, completedAt: null }
          : filters.overdue === false ? { OR: [{ dueOn: null }, { dueOn: { gte: today } }, { completedAt: { not: null } }] } : {}),
      };
      return db.task.findMany({ where, orderBy: { id: "asc" }, take: limit + 1, select: taskSummary });
    },
    async getTask(user: string, org: string, project: string, id: string) {
      const { project: p } = await readAccess(db, user, org, project);
      const row = await db.task.findFirst({
        where: { organizationId: org, projectId: p.id, id, archivedAt: null }, select: taskSummary,
      });
      if (!row) throw missing();
      return row;
    },
    async updateTask(user:string,org:string,project:string,id:string,expectedVersion:number,changes:TaskChanges) {
      await editAccess(db,user,org,project,id,changes);
      const updated=await db.$transaction(async tx=>{
      await lockOrganization(tx,org);
      const {membership,task:old}=await editAccess(tx,user,org,project,id,changes);
      // Use the serialized row for reopen checks. A preflight read can already be obsolete.
      const target = changes.assigneeId === undefined ? old.assigneeId : changes.assigneeId;
      await lockMemberAccounts(tx, org, membership.id, target ?? undefined);
      await readAccess(tx, user, org, project);
      if(!Number.isSafeInteger(expectedVersion)||expectedVersion<1)throw new ProjectError(400,"INVALID_BODY","Request body is invalid.");
      if(old.version!==expectedVersion)throw conflict();
      if(changes.milestoneId && changes.milestoneId!==old.milestoneId && !await tx.milestone.findFirst({where:{organizationId:org,projectId:project,id:changes.milestoneId,archivedAt:null},select:{id:true}}))throw missing();
      const reopening=old.status==="DONE" && changes.status!==undefined && changes.status!=="DONE";
      const assignee=changes.assigneeId===undefined?old.assigneeId:changes.assigneeId;
      if(assignee && (reopening || assignee!==old.assigneeId))await requireEligibleAssignee(tx,org,project,assignee);
      const data:TaskChanges & {completedAt?:Date|null}={};const delta:Record<string,{old:string|number|null;new:string|number|null}>={};
      for(const key of ["title","description","status","priority","dueOn","milestoneId","assigneeId"] as const){const value=changes[key];if(value===undefined)continue;const before=old[key];const previous=before instanceof Date?before.toISOString().slice(0,10):before;const next=value instanceof Date?value.toISOString().slice(0,10):value;if(previous===next)continue;
        Object.assign(data,{[key]:value});delta[key]={old:previous,new:next};
      }
      if(changes.status!==undefined && changes.status!==old.status){data.completedAt=changes.status==="DONE"?new Date():null;delta.completedAt={old:old.completedAt?.toISOString()??null,new:data.completedAt?.toISOString()??null};}
      if(!Object.keys(delta).length)return old;
      const updated=await tx.task.updateMany({where:{organizationId:org,projectId:project,id,archivedAt:null,version:expectedVersion},data:{...data,version:{increment:1},updatedAt:new Date()}});
      if(updated.count!==1)throw conflict();
      const row=await tx.task.findFirstOrThrow({where:{organizationId:org,projectId:project,id,archivedAt:null},select:taskSummary});
      const source=await event(tx,org,project,id,membership.id,"task.updated",row.version,delta);
      if(old.status!==row.status && row.assigneeId){
        const matching=await tx.workflowRule.findFirst({where:{organizationId:org,projectId:project,fromStatus:old.status,toStatus:row.status,enabled:true,recipientPolicy:"assignee"},select:{id:true}});
        if(matching){
          const eligible=await tx.projectMembership.findFirst({where:{organizationId:org,projectId:project,memberId:row.assigneeId,endedAt:null,member:{removedAt:null,role:{in:["owner","manager","member"]},user:{disabledAt:null}}},select:{memberId:true}});
          if(eligible)await tx.notificationTarget.create({data:{organizationId:org,sourceEventId:source.id,recipientId:eligible.memberId}});
        }
      }
      return row;
    }); if(updated.version!==expectedVersion)publish?.({version:1,type:"tasks.changed",organizationId:org,projectId:project,taskId:id});return updated; },
  };
}
