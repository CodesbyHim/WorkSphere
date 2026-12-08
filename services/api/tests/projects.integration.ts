import { createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PrismaClient } from "../src/generated/prisma/client.js";
import { localDatabase } from "../prisma/targets.js";
import { seedFixtures } from "../prisma/fixtures.js";
import { createProjectService } from "../src/projects/service.js";
import { createOrganizationService } from "../src/organizations/service.js";
import { createApp } from "../src/app.js";
import { parseEnvironment } from "../src/config/env.js";
import { AuthenticationError } from "../src/identity/credentials.js";
import type { AuthDependencies } from "../src/routes/auth.routes.js";

const url=localDatabase(process.env.TEST_DATABASE_URL,["worksphere_test"]), prisma=new PrismaClient({adapter:new PrismaPg({connectionString:url.href,max:8})});
const projects=createProjectService(prisma), organizations=createOrganizationService(prisma);
const org="00000000-013b-4000-8000-000000000001", foreign="00000000-013b-4000-8000-000000000002";
const owner="00000000-013b-4000-8000-000000000011", manager="00000000-013b-4000-8000-000000000013", auditor="00000000-013b-4000-8000-000000000014", platform="00000000-013b-4000-8000-000000000016";
const secret=Buffer.alloc(32,9).toString("base64url"), parsed=parseEnvironment({POSTGRES_PASSWORD:"fixture",REDIS_PASSWORD:"fixture",AUTH_JWT_SECRET:secret,AUTH_TRUSTED_ORIGIN:"http://localhost:3000"});
if(!parsed.success)throw new Error("Invalid test configuration");
let acting=owner;const session="project-test-session",csrf=createHmac("sha256",Buffer.from(secret,"base64url")).update(`csrf:${session}`).digest("base64url");
const app=createApp({postgres:async()=>true,redis:async()=>true,analytics:async()=>true},()=>true,{sessions:{authenticate:async()=>({identity:{id:acting},sessionId:session})},redis:{} as never,config:parsed.data,prisma} as unknown as AuthDependencies);
const mutate=(method:"post"|"patch"|"delete",path:string)=>request(app)[method](path).set("Origin","http://localhost:3000").set("X-CSRF-Token",csrf).set("Cookie",[`ws_access=fake`,`ws_csrf=${csrf}`]).set("Content-Type","application/json");
beforeAll(async()=>{expect((await prisma.$queryRaw<{name:string}[]>`SELECT current_database() AS name`)[0]?.name).toBe("worksphere_test");await seedFixtures(url.href);});
afterAll(async()=>{await prisma.$disconnect();});
const addMember=async(role="member")=>{const user=await prisma.user.create({data:{normalizedEmail:`${randomUUID()}@example.test`,displayName:"Synthetic",passwordHash:"!"}});const membership=await prisma.membership.create({data:{organizationId:org,userId:user.id,role}});return membership;};

it("restricts team creation and enrollment to owners and active same-tenant membership",async()=>{
  const teamName=`Research ${randomUUID()}`;const team=await projects.createTeam(owner,org,` ${teamName} `,"team-create");expect(team.name).toBe(teamName);
  await expect(projects.createTeam(manager,org,"No","denied")).rejects.toMatchObject({status:403});
  await expect(projects.createTeam(platform,org,"No","platform")).rejects.toMatchObject({status:404});
  const member=await addMember();await projects.enroll(owner,org,team.id,member.id,"team-enroll");
  await expect(projects.enroll(owner,org,team.id,member.id,"duplicate")).rejects.toMatchObject({status:409});
  const foreignMembership=await prisma.membership.findFirstOrThrow({where:{organizationId:foreign}});
  await expect(projects.enroll(owner,org,team.id,foreignMembership.id,"cross-tenant")).rejects.toMatchObject({status:404});
  await expect(projects.enroll(owner,org,team.id,"00000000-013b-4000-8000-000000000026","inactive")).rejects.toMatchObject({status:404});
  const project=await projects.createProject(owner,org,`INACT-${randomUUID().slice(0,8)}`,"Inactive target","create");
  await expect(projects.grant(owner,org,project.id,"00000000-013b-4000-8000-000000000026","inactive-grant")).rejects.toMatchObject({status:404});
});

it("requires explicit project grants and enforces role and tenant boundaries",async()=>{
  const project=await projects.createProject(owner,org,`API-${randomUUID().slice(0,8)}`,"New project","project-create");
  await expect(projects.getProject(manager,org,project.id)).rejects.toMatchObject({status:404});
  await expect(projects.createProject(platform,org,`ADMIN-${randomUUID().slice(0,8)}`,"Denied","platform-create")).rejects.toMatchObject({status:404});
  await expect(projects.grant(platform,org,project.id,(await addMember()).id,"platform-grant")).rejects.toMatchObject({status:404});
  await expect(projects.getProject(platform,org,project.id)).rejects.toMatchObject({status:404});
  const managerMember=await addMember("manager");
  const team=await projects.createTeam(owner,org,`Roster only ${randomUUID()}`,"roster");await projects.enroll(owner,org,team.id,managerMember.id,"roster-manager");
  await expect(projects.getProject(manager,org,"00000000-013b-4000-8000-000000000061")).rejects.toMatchObject({status:404});
  await projects.grant(owner,org,project.id,managerMember.id,"grant-manager");
  expect((await projects.getProject(managerMember.userId,org,project.id)).id).toBe(project.id);
  await expect(projects.grant(owner,org,project.id,managerMember.id,"duplicate-grant")).rejects.toMatchObject({status:409});
  await expect(projects.getProject(manager,foreign,project.id)).rejects.toMatchObject({status:404});
  await expect(projects.getProject(auditor,org,project.id)).rejects.toMatchObject({status:404});
  const auditorMember=await prisma.membership.findFirstOrThrow({where:{organizationId:org,userId:auditor}});await projects.grant(owner,org,project.id,auditorMember.id,"grant-auditor");
  expect((await projects.getProject(auditor,org,project.id)).id).toBe(project.id);
  await expect(projects.updateProject(auditor,org,project.id,{title:"Forbidden"},"auditor-edit")).rejects.toMatchObject({status:403});
  await expect(projects.updateProject(managerMember.userId,org,project.id,{title:"Updated"},"manager-edit")).resolves.toMatchObject({title:"Updated"});
  await expect(projects.updateProject(managerMember.userId,org,project.id,{archived:true},"manager-archive")).rejects.toMatchObject({status:403});
});

it("revokes grant access and preserves ended history",async()=>{
  const project=await projects.createProject(owner,org,`RVK-${randomUUID().slice(0,8)}`,"Revocation","create");
  const target=await addMember();await projects.grant(owner,org,project.id,target.id,"grant");
  await projects.revoke(owner,org,project.id,target.id,"revoke");
  await expect(projects.getProject(target.userId,org,project.id)).rejects.toMatchObject({status:404});
  const rows=await projects.grants(owner,org,project.id);expect(rows.find(x=>x.memberId===target.id)?.endedAt).toBeInstanceOf(Date);
  await projects.grant(owner,org,project.id,target.id,"regrant");expect((await projects.getProject(target.userId,org,project.id)).id).toBe(project.id);
});

it("ends grants transactionally on organization removal and never restores them on reactivation",async()=>{
  const lifecycleRequest=randomUUID();const project=await projects.createProject(owner,org,`LIFE-${randomUUID().slice(0,8)}`,"Lifecycle","create");const target=await addMember();
  await projects.grant(owner,org,project.id,target.id,"before-removal");await organizations.remove(owner,org,target.id,lifecycleRequest);
  expect(await prisma.projectMembership.count({where:{organizationId:org,projectId:project.id,memberId:target.id,endedAt:{not:null}}})).toBe(1);
  await prisma.membership.update({where:{id:target.id},data:{removedAt:null}});
  await expect(projects.getProject(target.userId,org,project.id)).rejects.toMatchObject({status:404});
  expect(await prisma.auditEvent.count({where:{organizationId:org,requestId:lifecycleRequest,action:"membership.resource_access_ended"}})).toBe(1);
});

it("serializes concurrent grant and revocation with durable matching audits",async()=>{
  const project=await projects.createProject(owner,org,`RACE-${randomUUID().slice(0,8)}`,"Race","create");const target=await addMember();
  const grantRequest=randomUUID(),revokeRequest=randomUUID();const outcomes=await Promise.allSettled([projects.grant(owner,org,project.id,target.id,grantRequest),projects.revoke(owner,org,project.id,target.id,revokeRequest)]);
  expect(outcomes.some(x=>x.status==="fulfilled")).toBe(true);
  const row=await prisma.projectMembership.findUniqueOrThrow({where:{organizationId_projectId_memberId:{organizationId:org,projectId:project.id,memberId:target.id}}});
  expect(await prisma.auditEvent.count({where:{organizationId:org,requestId:{in:[grantRequest,revokeRequest]}}})).toBe(outcomes.filter(x=>x.status==="fulfilled").length);
  expect(row.endedAt===null).toBe(outcomes[1]?.status!=="fulfilled");
});

it("serializes a project grant against organization membership removal",async()=>{
  const project=await projects.createProject(owner,org,`MEMR-${randomUUID().slice(0,8)}`,"Membership race","create"),target=await addMember();
  const grantRequest=randomUUID(),removeRequest=randomUUID();await Promise.allSettled([projects.grant(owner,org,project.id,target.id,grantRequest),organizations.remove(owner,org,target.id,removeRequest)]);
  expect(await prisma.projectMembership.count({where:{organizationId:org,projectId:project.id,memberId:target.id,endedAt:null}})).toBe(0);
  expect(await prisma.auditEvent.count({where:{organizationId:org,requestId:{in:[grantRequest,removeRequest]}}})).toBeGreaterThanOrEqual(1);
});

it("enforces endpoint authentication, CSRF, body validation and safe resource scope",async()=>{
  const noAuth=createApp({postgres:async()=>true,redis:async()=>true,analytics:async()=>true},()=>true,{sessions:{authenticate:async()=>{throw new AuthenticationError();}},redis:{} as never,config:parsed.data,prisma} as unknown as AuthDependencies);
  await request(noAuth).get(`/api/v1/organizations/${org}/teams`).expect(401);
  await request(app).get(`/api/v1/organizations/${org}/teams`).set("Cookie","ws_access=fake").expect(200);
  await request(app).post(`/api/v1/organizations/${org}/teams`).set("Cookie","ws_access=fake").send({name:"Missing CSRF"}).expect(403);
  await mutate("post",`/api/v1/organizations/${org}/teams`).send({name:""}).expect(400);
  const made=await mutate("post",`/api/v1/organizations/${org}/teams`).send({name:`HTTP team ${randomUUID()}`}).expect(201);
  expect(made.body.team).not.toHaveProperty("canonicalName");
  await request(app).get(`/api/v1/organizations/${org}/teams/${made.body.team.id}`).set("Cookie","ws_access=fake").expect(200);
  const updatedTeam=await mutate("patch",`/api/v1/organizations/${org}/teams/${made.body.team.id}`).send({name:`HTTP renamed ${randomUUID()}`}).expect(200);
  expect(updatedTeam.body.team.name).toMatch(/^HTTP renamed /);
  const rosterTarget=await addMember();
  await mutate("post",`/api/v1/organizations/${org}/teams/${made.body.team.id}/memberships`).send({membershipId:rosterTarget.id}).expect(201);
  const roster=await request(app).get(`/api/v1/organizations/${org}/teams/${made.body.team.id}/memberships`).set("Cookie","ws_access=fake").expect(200);
  expect(roster.body.data.some((row:{memberId:string})=>row.memberId===rosterTarget.id)).toBe(true);
  await mutate("delete",`/api/v1/organizations/${org}/teams/${made.body.team.id}/memberships/${rosterTarget.id}`).send({}).expect(204);
  const project=await mutate("post",`/api/v1/organizations/${org}/projects`).send({projectKey:`HTTP-${randomUUID().slice(0,8)}`,title:"HTTP project"}).expect(201);
  await request(app).get(`/api/v1/organizations/${org}/projects`).set("Cookie","ws_access=fake").expect(200);
  await request(app).get(`/api/v1/organizations/${org}/projects/${project.body.project.id}`).set("Cookie","ws_access=fake").expect(200);
  await mutate("patch",`/api/v1/organizations/${org}/projects/${project.body.project.id}`).send({title:"HTTP updated"}).expect(200);
  const target=await addMember();
  const grant=await mutate("post",`/api/v1/organizations/${org}/projects/${project.body.project.id}/grants`).send({membershipId:target.id}).expect(201);
  expect(grant.body.grant.active).toBe(true);
  await request(app).get(`/api/v1/organizations/${org}/projects/${project.body.project.id}/grants`).set("Cookie","ws_access=fake").expect(200);
  await mutate("delete",`/api/v1/organizations/${org}/projects/${project.body.project.id}/grants/${target.id}`).send({}).expect(204);
  acting=manager;await mutate("post",`/api/v1/organizations/${org}/teams`).send({name:`Denied ${randomUUID()}`}).expect(403);
  await mutate("post",`/api/v1/organizations/${org}/projects`).send({projectKey:`DENIED-${randomUUID().slice(0,8)}`,title:"Denied"}).expect(403);
  acting=owner;
  await request(app).get(`/api/v1/organizations/${foreign}/teams`).set("Cookie","ws_access=fake").expect(404);
  acting="00000000-013b-4000-8000-000000000015";await request(app).get(`/api/v1/organizations/${org}/teams`).set("Cookie","ws_access=fake").expect(404);
});

it("rolls back a grant when its transactional audit insert fails",async()=>{
  const project=await projects.createProject(owner,org,`AUD-${randomUUID().slice(0,8)}`,"Audit atomicity","create"),target=await addMember();
  await expect(projects.grant(owner,org,project.id,target.id,null as unknown as string)).rejects.toThrow();
  expect(await prisma.projectMembership.count({where:{organizationId:org,projectId:project.id,memberId:target.id}})).toBe(0);
  expect(await prisma.auditEvent.count({where:{organizationId:org,subjectKey:project.id,action:"project.access_granted"}})).toBe(0);
});
