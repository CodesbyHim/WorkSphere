import { createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { localDatabase } from "../prisma/targets.js";
import { seedFixtures } from "../prisma/fixtures.js";
import { createProjectService } from "../src/projects/service.js";
import { createOrganizationService } from "../src/organizations/service.js";
import { createWorkService } from "../src/work/service.js";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import { AuthenticationError } from "../src/identity/credentials.js";
import type { AuthDependencies } from "../src/routes/auth.routes.js";

const url=localDatabase(process.env.TEST_DATABASE_URL,["worksphere_test"]);
const client=()=>new PrismaClient({adapter:new PrismaPg({connectionString:url.href,max:4})});
const db=client(),other=client();
const org="00000000-013b-4000-8000-000000000001",foreign="00000000-013b-4000-8000-000000000002";
const owner="00000000-013b-4000-8000-000000000011",auditor="00000000-013b-4000-8000-000000000014",platform="00000000-013b-4000-8000-000000000016";
const secret=Buffer.alloc(32,9).toString("base64url"),parsed=parseEnvironment({POSTGRES_PASSWORD:"fixture",REDIS_PASSWORD:"fixture",AUTH_JWT_SECRET:secret,AUTH_TRUSTED_ORIGIN:"http://localhost:3000"});
if(!parsed.success)throw new Error("Invalid test configuration");
const csrf=(session:string)=>createHmac("sha256",Buffer.from(secret,"base64url")).update(`csrf:${session}`).digest("base64url");
function appFor(user:string,prisma=db,authenticated=true){const session=randomUUID();const app=createApp({postgres:async()=>true,redis:async()=>true,analytics:async()=>true},()=>true,{sessions:{authenticate:async()=>{if(!authenticated)throw new AuthenticationError();return{identity:{id:user},sessionId:session};}},redis:{} as never,config:parsed.data,prisma} as unknown as AuthDependencies);return{app,session};}
function patch(actor:ReturnType<typeof appFor>,path:string,body:object){const proof=csrf(actor.session);return request(actor.app).patch(path).set("Origin","http://localhost:3000").set("X-CSRF-Token",proof).set("Cookie",[`ws_access=fake`,`ws_csrf=${proof}`]).set("Content-Type","application/json").send(body);}
const projects=createProjectService(db),work=createWorkService(db);
async function setup(role:"manager"|"member"="manager"){const project=await projects.createProject(owner,org,`EDIT-${randomUUID().slice(0,8)}`,"Task edits","create");const user=await db.user.create({data:{normalizedEmail:`${randomUUID()}@example.test`,displayName:"Task actor",passwordHash:"!"}});const assignee=await db.membership.create({data:{organizationId:org,userId:user.id,role}});await projects.grant(owner,org,project.id,assignee.id,"grant");const task=await work.createTask(owner,org,project.id,{title:"Original",description:"",status:"TODO",priority:"MEDIUM",dueOn:null,milestoneId:null,assigneeId:assignee.id,parentId:null});return{project,task,assignee,path:`/api/v1/organizations/${org}/projects/${project.id}/tasks/${task.id}`};}
async function counts(taskId:string){return{activity:await db.activity.count({where:{taskId,kind:"task.updated"}}),outbox:await db.outboxEvent.count({where:{activity:{taskId},kind:"task.updated"}})};}
async function contended<T,U>(left:()=>Promise<T>,right:()=>Promise<U>){let unlock!:()=>void;let locked!:()=>void;const held=new Promise<void>(resolve=>{unlock=resolve;});const ready=new Promise<void>(resolve=>{locked=resolve;});const blocker=other.$transaction(async tx=>{await tx.$queryRaw`SELECT id FROM organizations WHERE id=${org}::uuid FOR UPDATE`;locked();await held;});await ready;const pending=Promise.allSettled([left(),right()]);try{let waiters=0;for(let i=0;i<200;i++){const rows=await db.$queryRaw<{count:bigint}[]>`SELECT count(*)::bigint AS count FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%FROM organizations%' AND pid<>pg_backend_pid()`;waiters=Number(rows[0]?.count??0);if(waiters>=2)break;await new Promise(resolve=>setTimeout(resolve,10));}expect(waiters).toBeGreaterThanOrEqual(2);}finally{unlock();await blocker;}return pending;}
beforeAll(async()=>{expect((await db.$queryRaw<{name:string}[]>`SELECT current_database() AS name`)[0]?.name).toBe("worksphere_test");await seedFixtures(url.href);});
afterAll(async()=>{await db.$disconnect();await other.$disconnect();});

it("serializes two independent HTTP clients and permits a refreshed subsequent edit",async()=>{
  const {task,path,assignee}=await setup();const first=appFor(owner,db),second=appFor(assignee.userId,other);
  const outcomes=await contended(()=>patch(first,path,{expectedVersion:1,title:"First"}).then(x=>x),()=>patch(second,path,{expectedVersion:1,status:"IN_PROGRESS"}).then(x=>x));
  expect(outcomes.every(x=>x.status==="fulfilled")).toBe(true);const results=outcomes.map(x=>x.status==="fulfilled"?x.value:undefined).filter(x=>x!==undefined);
  expect(results.map(x=>x.status).sort()).toEqual([200,409]);
  const winner=results.find(x=>x.status===200)!;const loser=results.find(x=>x.status===409)!;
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

it("serializes grant revocation and editing without restoring an ineligible assignment",async()=>{
  const {task,path,project,assignee}=await setup();const outcomes=await contended(()=>patch(appFor(assignee.userId),path,{expectedVersion:1,status:"IN_PROGRESS"}).then(x=>x),()=>projects.revoke(owner,org,project.id,assignee.id,"revoke-race"));
  const response=outcomes[0];if(response.status==="fulfilled")expect([200,404,409]).toContain(response.value.status);
  const stored=await db.task.findUniqueOrThrow({where:{id:task.id}});expect(stored.assigneeId).toBeNull();
  expect(await db.activity.count({where:{taskId:task.id,kind:"task.assignment_revoked"}})).toBe(1);
  expect(await db.outboxEvent.count({where:{activity:{taskId:task.id},kind:"task.assignment_revoked"}})).toBe(1);
});

it("serializes membership removal and editing without surviving access or assignment",async()=>{
  const {task,path,assignee}=await setup("member");const actor=appFor(assignee.userId);
  const results=await contended(()=>patch(actor,path,{expectedVersion:1,status:"IN_REVIEW"}).then(x=>x),()=>createOrganizationService(other).remove(owner,org,assignee.id,"remove-race"));
  if(results[1]?.status==="rejected")throw results[1].reason;
  if(results[0]?.status==="fulfilled")expect([200,404,409]).toContain(results[0].value.status);
  expect((await db.task.findUniqueOrThrow({where:{id:task.id}})).assigneeId).toBeNull();
  await patch(actor,path,{expectedVersion:2,status:"DONE"}).expect(404);
});
