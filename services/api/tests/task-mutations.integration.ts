import { createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { localDatabase } from "../prisma/targets.js";
import { seedFixtures } from "../prisma/fixtures.js";
import { createProjectService } from "../src/projects/service.js";
import { createWorkService } from "../src/work/service.js";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import { AuthenticationError } from "../src/identity/credentials.js";
import type { AuthDependencies } from "../src/routes/auth.routes.js";

const url=localDatabase(process.env.TEST_DATABASE_URL,["worksphere_test"]);
const applicationName=`task-mutations-${randomUUID()}`;
const client=()=>new PrismaClient({adapter:new PrismaPg({connectionString:url.href,max:4,application_name:applicationName})});
const db=client(),other=client();
const org="00000000-013b-4000-8000-000000000001",foreign="00000000-013b-4000-8000-000000000002";
const owner="00000000-013b-4000-8000-000000000011",auditor="00000000-013b-4000-8000-000000000014",platform="00000000-013b-4000-8000-000000000016";
const secret=Buffer.alloc(32,9).toString("base64url"),parsed=parseEnvironment({POSTGRES_PASSWORD:"fixture",REDIS_PASSWORD:"fixture",AUTH_JWT_SECRET:secret,AUTH_TRUSTED_ORIGIN:"http://localhost:3000"});
if(!parsed.success)throw new Error("Invalid test configuration");
const csrf=(session:string)=>createHmac("sha256",Buffer.from(secret,"base64url")).update(`csrf:${session}`).digest("base64url");
function appFor(user:string,prisma=db,authenticated=true){const session=randomUUID();const app=createApp({postgres:async()=>true,redis:async()=>true,analytics:async()=>true},()=>true,{sessions:{authenticate:async()=>{if(!authenticated)throw new AuthenticationError();return{identity:{id:user},sessionId:session};}},redis:{} as never,config:parsed.data,prisma} as unknown as AuthDependencies);return{app,session};}
function mutate(actor:ReturnType<typeof appFor>,method:"post"|"patch"|"delete",path:string,body:object){
  const proof=csrf(actor.session);
  return request(actor.app)[method](path).set("Origin","http://localhost:3000").set("X-CSRF-Token",proof)
    .set("Cookie",[`ws_access=fake`,`ws_csrf=${proof}`]).set("Content-Type","application/json").send(body);
}
const patch=(actor:ReturnType<typeof appFor>,path:string,body:object)=>mutate(actor,"patch",path,body);
const projects=createProjectService(db),work=createWorkService(db);
async function setup(role:"manager"|"member"="manager"){const project=await projects.createProject(owner,org,`EDIT-${randomUUID().slice(0,8)}`,"Task edits","create");const user=await db.user.create({data:{normalizedEmail:`${randomUUID()}@example.test`,displayName:"Task actor",passwordHash:"!"}});const assignee=await db.membership.create({data:{organizationId:org,userId:user.id,role}});await projects.grant(owner,org,project.id,assignee.id,"grant");const task=await work.createTask(owner,org,project.id,{title:"Original",description:"",status:"TODO",priority:"MEDIUM",dueOn:null,milestoneId:null,assigneeId:assignee.id,parentId:null});return{project,task,assignee,path:`/api/v1/organizations/${org}/projects/${project.id}/tasks/${task.id}`};}
async function counts(taskId:string){return{activity:await db.activity.count({where:{taskId,kind:"task.updated"}}),outbox:await db.outboxEvent.count({where:{activity:{taskId},kind:"task.updated"}})};}

it("reads scoped activity with pagination, safe actors and validation",async()=>{
  const {task,path,assignee}=await setup();
  const actor=appFor(owner);
  await patch(actor,path,{expectedVersion:1,title:"History update"}).expect(200);
  const first=await request(actor.app).get(`${path}/activity?limit=1`).set("Cookie","ws_access=fake").expect(200);
  expect(first.body.data).toHaveLength(1);expect(first.body.nextCursor).toBeTruthy();
  expect(first.body.data[0]).toMatchObject({kind:"task.created",acceptedVersion:1,actor:{displayName:"cobalt-owner"}});
  expect(first.body.data[0].actorMember).toBeUndefined();expect(first.body.data[0].delta.taskId).toBeUndefined();
  const second=await request(actor.app).get(`${path}/activity?limit=1&cursor=${first.body.nextCursor}`).set("Cookie","ws_access=fake").expect(200);
  expect(second.body.data[0]).toMatchObject({kind:"task.updated",acceptedVersion:2,delta:{title:{old:task.title,new:"History update"}}});
  expect(second.body.nextCursor).toBeNull();
  await request(actor.app).get(`${path}/activity?limit=0`).set("Cookie","ws_access=fake").expect(400);
  await request(actor.app).get(`${path}/activity?cursor=${randomUUID()}`).set("Cookie","ws_access=fake").expect(404);
  await request(appFor(platform).app).get(`${path}/activity`).set("Cookie","ws_access=fake").expect(404);
  await request(appFor(owner,db,false).app).get(`${path}/activity`).expect(401);
  await request(actor.app).get(`${path.replace(org,foreign)}/activity`).set("Cookie","ws_access=fake").expect(404);
  const member=appFor(assignee.userId);
  await patch(member,path,{expectedVersion:2,status:"IN_PROGRESS"}).expect(200);
  await db.membership.update({where:{id:assignee.id},data:{removedAt:new Date()}});
  const removed=await request(actor.app).get(`${path}/activity`).set("Cookie","ws_access=fake").expect(200);
  expect(removed.body.data[2].actor).toBeNull();
});
async function withOrganizationLock<T>(run:()=>Promise<T>) {
  const held=Promise.withResolvers<void>(), ready=Promise.withResolvers<void>();
  const blocker=other.$transaction(async tx=>{
    await tx.$queryRaw`SELECT id FROM organizations WHERE id=${org}::uuid FOR UPDATE`;
    ready.resolve();
    await held.promise;
  });
  try {
    await Promise.race([ready.promise,blocker]);
    return await run();
  } finally {
    held.resolve();
    await blocker;
  }
}
async function waitForOrganizationLockWaiters(expected:number) {
  let waiters=0;
  for(let attempt=0;attempt<150;attempt++){
    const [row]=await db.$queryRaw<{count:bigint}[]>`SELECT count(*) AS count FROM pg_stat_activity
      WHERE application_name=${applicationName} AND wait_event_type='Lock' AND query LIKE '%FROM organizations%'`;
    waiters=Number(row.count);
    if(waiters===expected)return;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  expect(waiters).toBe(expected);
}
async function contended<T>(first:()=>Promise<T>,second:()=>Promise<T>) {
  const pending:Promise<PromiseSettledResult<T>>[]=[];
  const queue=(start:()=>Promise<T>)=>pending.push(start().then(
    value=>({status:"fulfilled",value}),reason=>({status:"rejected",reason}),
  ));
  try {
    await withOrganizationLock(async()=>{
      queue(first);
      await waitForOrganizationLockWaiters(1);
      queue(second);
      await waitForOrganizationLockWaiters(2);
    });
  } finally {
    await Promise.all(pending);
  }
  const [left,right]=await Promise.all(pending);
  if(left.status==="rejected")throw left.reason;
  if(right.status==="rejected")throw right.reason;
  return [left.value,right.value] as const;
}
beforeAll(async()=>{expect((await db.$queryRaw<{name:string}[]>`SELECT current_database() AS name`)[0]?.name).toBe("worksphere_test");await seedFixtures(url.href);});
afterAll(async()=>{await db.$disconnect();await other.$disconnect();});

it("serializes two independent HTTP clients and permits a refreshed subsequent edit",async()=>{
  const {task,path,assignee}=await setup();const first=appFor(owner,db),second=appFor(assignee.userId,other);
  const [winner,loser]=await contended(()=>patch(first,path,{expectedVersion:1,title:"First"}).then(x=>x),()=>patch(second,path,{expectedVersion:1,status:"IN_PROGRESS"}).then(x=>x));
  expect([winner.status,loser.status]).toEqual([200,409]);
  expect(winner.body.task.version).toBe(2);expect(loser.body.error).toEqual({code:"CONFLICT",message:"Task has changed. Reload it and reconcile your draft.",requestId:expect.any(String)});
  const stored=await db.task.findUniqueOrThrow({where:{id:task.id}});expect(stored.version).toBe(2);expect(stored.title).toBe(winner.body.task.title);expect(stored.status).toBe(winner.body.task.status);expect(stored.title==="First" || stored.status==="IN_PROGRESS").toBe(true);expect(await counts(task.id)).toEqual({activity:1,outbox:1});
  await patch(first,path,{expectedVersion:1,title:"Retry"}).expect(409);expect(await counts(task.id)).toEqual({activity:1,outbox:1});
  await patch(first,path,{expectedVersion:1,title:stored.title}).expect(409);expect(await counts(task.id)).toEqual({activity:1,outbox:1});
  const refreshed=await patch(first,path,{expectedVersion:2,title:"Next"}).expect(200);expect(refreshed.body.task.version).toBe(3);expect(await counts(task.id)).toEqual({activity:2,outbox:2});
});

it("updates approved fields and reassigns or unassigns an eligible project member",async()=>{
  const {task,path,project,assignee}=await setup();const actor=appFor(owner);const user=await db.user.create({data:{normalizedEmail:`${randomUUID()}@example.test`,displayName:"Eligible",passwordHash:"!"}});const target=await db.membership.create({data:{organizationId:org,userId:user.id,role:"member"}});await projects.grant(owner,org,project.id,target.id,"eligible");
  const changed=await patch(actor,path,{expectedVersion:1,title:"Replanned",description:"Detail",priority:"HIGH",dueOn:"2027-02-01",assigneeId:target.id}).expect(200);
  expect(changed.body.task).toMatchObject({version:2,title:"Replanned",description:"Detail",priority:"HIGH",assigneeId:target.id});
  const activity=await db.activity.findFirstOrThrow({where:{taskId:task.id,acceptedVersion:2}});expect(activity.delta).toMatchObject({assigneeId:{old:assignee.id,new:target.id},priority:{old:"MEDIUM",new:"HIGH"}});
  await patch(actor,path,{expectedVersion:2,assigneeId:null,dueOn:null}).expect(200);
  expect((await db.task.findUniqueOrThrow({where:{id:task.id}})).assigneeId).toBeNull();expect(await counts(task.id)).toEqual({activity:2,outbox:2});
});

it("enforces member field scope, auditor and platform isolation, and task visibility",async()=>{
  const {task,path,project,assignee}=await setup("member");const member=appFor(assignee.userId),ownerApp=appFor(owner);
  await patch(member,path,{expectedVersion:1,title:"Denied"}).expect(403);
  await patch(member,path,{expectedVersion:1,status:"DONE",title:"Mixed"}).expect(403);
  expect((await db.task.findUniqueOrThrow({where:{id:task.id}})).version).toBe(1);expect(await counts(task.id)).toEqual({activity:0,outbox:0});
  const done=await patch(member,path,{expectedVersion:1,status:"DONE"}).expect(200);expect(done.body.task.completedAt).toBeTruthy();
  const reopened=await patch(member,path,{expectedVersion:2,status:"BLOCKED"}).expect(200);expect(reopened.body.task.completedAt).toBeNull();
  const auditMember=await db.membership.findFirstOrThrow({where:{organizationId:org,userId:auditor}});await projects.grant(owner,org,project.id,auditMember.id,"auditor-grant");
  await patch(appFor(auditor),path,{expectedVersion:3,status:"TODO"}).expect(403);
  await patch(appFor(platform),path,{expectedVersion:3,status:"TODO"}).expect(404);
  await patch(ownerApp,`/api/v1/organizations/${foreign}/projects/${project.id}/tasks/${task.id}`,{expectedVersion:3,title:"Foreign"}).expect(404);
  const wrong=await projects.createProject(owner,org,`WRONG-${randomUUID().slice(0,8)}`,"Wrong","create");await patch(ownerApp,`/api/v1/organizations/${org}/projects/${wrong.id}/tasks/${task.id}`,{expectedVersion:3,title:"Wrong"}).expect(404);
  expect(await counts(task.id)).toEqual({activity:2,outbox:2});
});

it("validates version, fields, assignment and CSRF; no-op keeps its version and history",async()=>{
  const {task,path,project,assignee}=await setup("member");const actor=appFor(owner);
  for(const body of [{title:"No version"},{expectedVersion:0,title:"Bad"},{expectedVersion:1.5,title:"Bad"},{expectedVersion:"1",title:"Bad"},{expectedVersion:1},{expectedVersion:1,completedAt:null},{expectedVersion:1,status:"UNKNOWN"},{expectedVersion:1,title:""}])await patch(actor,path,body).expect(400);
  await patch(actor,path,{expectedVersion:1,assigneeId:randomUUID()}).expect(400);
  const foreignAssignee=await db.membership.findFirstOrThrow({where:{organizationId:foreign,removedAt:null}});await patch(actor,path,{expectedVersion:1,assigneeId:foreignAssignee.id}).expect(400);
  const auditorAssignee=await db.membership.findFirstOrThrow({where:{organizationId:org,userId:auditor}});await patch(actor,path,{expectedVersion:1,assigneeId:auditorAssignee.id}).expect(400);
  await patch(actor,path,{expectedVersion:1,milestoneId:randomUUID()}).expect(404);
  await request(actor.app).patch(path).set("Cookie","ws_access=fake").send({expectedVersion:1,title:"CSRF"}).expect(403);
  await patch(appFor(owner,db,false),path,{expectedVersion:1,title:"Auth"}).expect(401);
  const noop=await patch(actor,path,{expectedVersion:1,title:task.title,status:task.status,assigneeId:assignee.id}).expect(200);expect(noop.body.task.version).toBe(1);expect(await counts(task.id)).toEqual({activity:0,outbox:0});
  await patch(actor,path,{expectedVersion:1,assigneeId:null}).expect(200);expect(await counts(task.id)).toEqual({activity:1,outbox:1});
  await patch(appFor(assignee.userId),path,{expectedVersion:2,status:"DONE"}).expect(403);
  expect((await db.project.findUniqueOrThrow({where:{id:project.id}})).archivedAt).toBeNull();
});

it.each(["unassign","replace"] as const)("requires explicit %s to reopen with a revoked assignee",async (resolution)=>{
  const {task,path,project,assignee}=await setup("member");
  const actor=appFor(owner);
  const done=await patch(actor,path,{expectedVersion:1,status:"DONE"}).expect(200);
  await projects.revoke(owner,org,project.id,assignee.id,"revoke-completed-assignee");
  await patch(actor,path,{expectedVersion:2,status:"TODO"}).expect(400);
  await patch(actor,path,{expectedVersion:2,status:"TODO",assigneeId:assignee.id}).expect(400);
  expect(await db.task.findUniqueOrThrow({where:{id:task.id}})).toMatchObject({
    status:"DONE",version:2,assigneeId:assignee.id,completedAt:new Date(done.body.task.completedAt),
  });
  expect(await counts(task.id)).toEqual({activity:1,outbox:1});
  const replacement=await db.membership.findFirstOrThrow({where:{organizationId:org,userId:owner}});
  const assigneeId=resolution==="replace"?replacement.id:null;
  const reopened=await patch(actor,path,{expectedVersion:2,status:"TODO",assigneeId}).expect(200);
  expect(reopened.body.task).toMatchObject({status:"TODO",version:3,assigneeId,completedAt:null});
  const activity=await db.activity.findFirstOrThrow({where:{taskId:task.id,acceptedVersion:3}});
  expect(activity.delta).toMatchObject({
    assigneeId:{old:assignee.id,new:assigneeId},completedAt:{old:done.body.task.completedAt,new:null},
  });
  expect(await db.outboxEvent.count({where:{activityId:activity.id,kind:"task.updated"}})).toBe(1);
});

it("rolls back the update when activity insertion fails on the real database",async()=>{
  const {task,path}=await setup();const before=await counts(task.id);
  await db.activity.create({data:{organizationId:org,projectId:task.projectId,taskId:task.id,actorKind:"member",actorMemberId:(await db.membership.findFirstOrThrow({where:{organizationId:org,userId:owner}})).id,kind:"collision",acceptedVersion:2,delta:{}}});
  await patch(appFor(owner),path,{expectedVersion:1,title:"Should roll back"}).expect(500);
  expect((await db.task.findUniqueOrThrow({where:{id:task.id}})).version).toBe(1);expect(await counts(task.id)).toEqual(before);
});

it("rolls back task and activity after a forced outbox insertion failure",async()=>{
  const {task}=await setup();const faulty=client().$extends({query:{outboxEvent:{async create({args,query}){await query(args);throw new Error("Injected outbox failure");}}}});
  try{await expect(createWorkService(faulty as unknown as PrismaClient).updateTask(owner,org,task.projectId,task.id,1,{title:"Rolled back"})).rejects.toThrow("Injected outbox failure");}finally{await faulty.$disconnect();}
  expect((await db.task.findUniqueOrThrow({where:{id:task.id}})).version).toBe(1);expect(await counts(task.id)).toEqual({activity:0,outbox:0});
});

it.each(["grant","membership"] as const)("serializes %s revocation and editing in both lock orders",async (revocation)=>{
  for(const editFirst of [true,false]){
    const {task,path,project,assignee}=await setup("member");
    const base=`/api/v1/organizations/${org}`;
    const grant = await db.projectMembership.findFirstOrThrow({where:{organizationId:org,projectId:project.id,memberId:assignee.id}});
    const revokePath=revocation==="grant"?`${base}/projects/${project.id}/grants/${assignee.id}`:`${base}/memberships/${assignee.id}`;
    const actor=appFor(assignee.userId), revoker=appFor(owner,other);
    const edit=()=>patch(actor,path,{expectedVersion:1,status:"IN_REVIEW"}).then(response=>response);
    const revoke=()=>mutate(revoker,"delete",revokePath,revocation==="membership"
      ? {expected:{role:assignee.role,joinedAt:assignee.joinedAt.toISOString(),enabled:true}} : {expectedGrantedAt:grant.grantedAt.toISOString()}).then(response=>response);
    const [edited,revoked]=editFirst?await contended(edit,revoke):[...(await contended(revoke,edit))].reverse();
    expect(edited.status).toBe(editFirst?200:404);
    expect(revoked.status).toBe(204);
    const version=editFirst?3:2;
    expect(await db.task.findUniqueOrThrow({where:{id:task.id}})).toMatchObject({
      version,assigneeId:null,status:editFirst?"IN_REVIEW":"TODO",
    });
    const activity=await db.activity.findMany({where:{taskId:task.id},orderBy:{acceptedVersion:"asc"}});
    expect(activity.map(row=>[row.kind,row.acceptedVersion])).toEqual([
      ["task.created",1],...(editFirst?[["task.updated",2]]:[]),["task.assignment_revoked",version],
    ]);
    const outbox=await db.outboxEvent.findMany({where:{activity:{taskId:task.id}}});
    expect(outbox.map(row=>[row.activityId,row.kind])).toEqual(expect.arrayContaining(activity.map(row=>[row.id,row.kind])));
    expect(outbox).toHaveLength(activity.length);
    await patch(actor,path,{expectedVersion:version,status:"DONE"}).expect(404);
  }
});

it("rejects unauthorized task creation and editing while the tenant lock is held",async()=>{
  const {path,project}=await setup();
  const actor=appFor(platform);
  await withOrganizationLock(async()=>{
    await patch(actor,path,{expectedVersion:1,status:"DONE"}).timeout({deadline:700}).expect(404);
    await mutate(actor,"post",`/api/v1/organizations/${org}/projects/${project.id}/tasks`,{title:"Denied"})
      .timeout({deadline:700}).expect(404);
  });
});
