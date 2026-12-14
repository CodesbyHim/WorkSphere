import { createHmac, randomUUID } from "node:crypto";
import request from "supertest";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PrismaClient,type Prisma } from "../src/generated/prisma/client.js";
import { localDatabase } from "../prisma/targets.js";
import { seedFixtures } from "../prisma/fixtures.js";
import { createProjectService } from "../src/projects/service.js";
import { createOrganizationService } from "../src/organizations/service.js";
import { createWorkService } from "../src/work/service.js";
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

const teamsPath = (organizationId = org) => `/api/v1/organizations/${organizationId}/teams`;
const get = (path: string) => request(app).get(path).set("Cookie", "ws_access=fake");

it("filters teams by literal name, validates page scope, and rejects stale and duplicate renames", async () => {
  acting = owner;
  const prefix = `Team ${randomUUID()}`;
  const directory = teamsPath();
  const first = await projects.createTeam(owner, org, `${prefix} % north`, "directory");
  const second = await projects.createTeam(owner, org, `${prefix} % south`, "directory");
  await projects.createTeam(owner, org, `${prefix} wildcard`, "directory");
  const window = `${directory}?limit=1&search=${encodeURIComponent(`${prefix.toUpperCase()} %`)}`;
  const one = await get(window).expect(200);
  expect(one.body.data).toEqual([expect.objectContaining({ id: [first.id, second.id].sort()[0], rosterCount: 0 })]);
  const cursor = one.body.nextCursor;
  const two = await get(`${window}&cursor=${cursor}`).expect(200);
  expect(two.body.data).toEqual([expect.objectContaining({ id: [first.id, second.id].sort()[1] })]);
  expect(two.body.nextCursor).toBeNull();
  for (const path of [
    `${directory}?cursor=${first.id}`,
    `${directory}?limit=0`,
    `${directory}?search=a&search=b`,
    `${directory}?limit=1&search=other&cursor=${cursor}`,
    `${directory}/${first.id}/memberships?limit=1&cursor=${cursor}`,
    window.replace(directory, teamsPath(foreign)) + `&cursor=${cursor}`,
  ]) expect((await get(path).expect(400)).body.error.code).toBe("INVALID_QUERY");
  const foreignTeam = await prisma.team.findFirstOrThrow({ where: { organizationId: foreign } });
  await get(`${directory}/${foreignTeam.id}`).expect(404);
  await mutate("post", directory).send({ name: first.name.toUpperCase() }).expect(409);
  const target = `${directory}/${first.id}`;
  await mutate("patch", target).send({ name: "No precondition" }).expect(400);
  const duplicate = await mutate("patch", target).send({ name: second.name, expectedName: first.name }).expect(409);
  expect(duplicate.body.error.code).toBe("TEAM_NAME_TAKEN");
  const edits = await Promise.all(["East", "West"].map(direction =>
    mutate("patch", target).send({ name: `${prefix} ${direction}`, expectedName: first.name })));
  expect(edits.map(edit => edit.status).sort()).toEqual([200, 409]);
  expect(edits.find(edit => edit.status === 409)?.body.error.code).toBe("TEAM_CHANGED");
  expect(await prisma.auditEvent.findMany({ where: { subjectKey: first.id, action: "team.updated" }, select: { detail: true } }))
    .toEqual([{ detail: { previousName: first.name, name: edits.find(edit => edit.status === 200)?.body.team.name } }]);
});

it("paginates eligible people and roster with minimal fields, and preserves disabled roster entries", async () => {
  acting = owner;
  const prefix = randomUUID();
  const team = await projects.createTeam(owner, org, prefix, "candidate-team");
  const [auditable, available, disabled, removed] = await Promise.all([addMember("auditor"), addMember(), addMember(), addMember()]);
  await prisma.user.updateMany({ where: { id: { in: [auditable.userId, available.userId, disabled.userId, removed.userId] } },
    data: { displayName: `Fixture ${prefix}` } });
  await projects.enroll(owner, org, team.id, disabled.id, "previously-enabled");
  await prisma.user.update({ where: { id: disabled.userId }, data: { disabledAt: new Date() } });
  await prisma.membership.update({ where: { id: removed.id }, data: { removedAt: new Date() } });
  const base = `${teamsPath()}/${team.id}`;
  const candidateQuery = `${base}/eligible-members?limit=1&search=${prefix}`;
  const first = await get(candidateQuery).expect(200);
  expect(first.body.data).toHaveLength(1);
  expect(first.body.data[0].user).toEqual({ displayName: `Fixture ${prefix}` });
  const second = await get(`${candidateQuery}&cursor=${first.body.nextCursor}`).expect(200);
  expect(second.body.nextCursor).toBeNull();
  expect([first.body.data[0].id, second.body.data[0].id]).toEqual([auditable.id, available.id].sort());
  await mutate("post", `${base}/memberships`).send({ membershipId: second.body.data[0].id }).expect(201);
  const remaining = await get(candidateQuery).expect(200);
  expect(remaining.body.data.map((item: { id: string }) => item.id)).toEqual([first.body.data[0].id]);
  for (const membershipId of [disabled.id, removed.id, (await prisma.membership.findFirstOrThrow({ where: { organizationId: foreign } })).id]) {
    await mutate("post", `${base}/memberships`).send({ membershipId }).expect(404);
  }
  await mutate("delete", `${base}/memberships/${disabled.id}`).send({ expectedJoinedAt: new Date(0).toISOString() }).expect(409);
  acting = auditor;
  try {
    const rosterUrl = `${base}/memberships?limit=1&search=${prefix}`;
    const rosterFirst = await get(rosterUrl).expect(200);
    const rosterSecond = await get(`${rosterUrl}&cursor=${rosterFirst.body.nextCursor}`).expect(200);
    expect(rosterSecond.body.nextCursor).toBeNull();
    const rows = [...rosterFirst.body.data, ...rosterSecond.body.data];
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.memberId === disabled.id).member).toEqual({
      id: disabled.id, enabled: false, role: "member", user: { displayName: `Fixture ${prefix}` },
    });
    expect((await get(base).expect(200)).body.team.rosterCount).toBe(2);
    await get(candidateQuery).expect(403);
    await mutate("patch", base).send({ name: "Denied", expectedName: team.name }).expect(403);
    await mutate("post", `${base}/memberships`).send({ membershipId: first.body.data[0].id }).expect(403);
    await mutate("delete", `${base}/memberships/${disabled.id}`).send({}).expect(403);
  } finally { acting = owner; }
});

it("rechecks current ownership in the team candidate query after the initial role check", async () => {
  const formerOwner = await addMember("owner");
  const team = await projects.createTeam(owner, org, randomUUID(), "candidate-ownership-race");
  const marker = randomUUID();
  const candidate = await addMember();
  await prisma.user.update({ where: { id: candidate.userId }, data: { displayName: marker } });
  const filters = { limit: 10, search: marker };
  expect(await projects.eligibleTeamMembers(formerOwner.userId, org, team.id, filters)).toMatchObject([{ id: candidate.id }]);
  const concurrent = prisma.$extends({ query: { membership: {
    async findMany({ args, query }) {
      await organizations.changeRole(owner, org, formerOwner.id, "manager", {
        role: "owner", joinedAt: formerOwner.joinedAt.toISOString(), enabled: true,
      }, "candidate-ownership-race");
      return query(args);
    },
  } } });
  const read = createProjectService(concurrent as unknown as PrismaClient);
  expect(await read.eligibleTeamMembers(formerOwner.userId, org, team.id, filters)).toEqual([]);
  await expect(projects.eligibleTeamMembers(formerOwner.userId, org, team.id, filters)).rejects.toMatchObject({ status: 403 });
});

it("keeps roster writes and audits atomic and preserves grants, tasks and unrelated roster entries", async () => {
  const target = await addMember();
  const team = await projects.createTeam(owner, org, randomUUID(), "team-atomicity");
  const other = await projects.createTeam(owner, org, randomUUID(), "other-team");
  const project = await projects.createProject(owner, org, `TEAM-${randomUUID().slice(0, 8)}`, "Explicit access", "team-project");
  const entries = () => prisma.teamMembership.findMany({ where: { organizationId: org, memberId: target.id }, select: { teamId: true } });
  const badRequest = null as unknown as string;
  await expect(projects.enroll(owner, org, team.id, target.id, badRequest)).rejects.toThrow();
  expect(await entries()).toEqual([]);
  const requestIds = [randomUUID(), randomUUID()];
  const duplicates = await Promise.allSettled(requestIds.map(id => projects.enroll(owner, org, team.id, target.id, id)));
  expect(duplicates.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(duplicates.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "TEAM_MEMBER_EXISTS" } });
  expect(await prisma.auditEvent.count({ where: { requestId: { in: requestIds }, action: "team.member_enrolled" } })).toBe(1);
  await expect(projects.getProject(target.userId, org, project.id)).rejects.toMatchObject({ status: 404 });
  await projects.enroll(owner, org, other.id, target.id, "other-enroll");
  await projects.grant(owner, org, project.id, target.id, "explicit-grant");
  const task = await prisma.task.create({ data: { organizationId: org, projectId: project.id, title: "Assigned", assigneeId: target.id } });
  await expect(projects.unenroll(owner, org, team.id, target.id, badRequest)).rejects.toThrow();
  expect(await entries()).toHaveLength(2);
  const removal = await Promise.allSettled([randomUUID(), randomUUID()].map(id =>
    projects.unenroll(owner, org, team.id, target.id, id)));
  expect(removal.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(removal.find(result => result.status === "rejected")).toMatchObject({ reason: { status: 404 } });
  expect(await entries()).toEqual([{ teamId: other.id }]);
  expect((await projects.getProject(target.userId, org, project.id)).id).toBe(project.id);
  expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId).toBe(target.id);
  expect(await prisma.auditEvent.count({ where: { subjectKey: team.id, action: "team.member_removed" } })).toBe(1);
});

it("serializes team administration with organization removal and rechecks authority after the tenant lock", async () => {
  const team = await projects.createTeam(owner, org, randomUUID(), "team-race");
  const target = await addMember();
  const [addition, removal] = await Promise.allSettled([
    projects.enroll(owner, org, team.id, target.id, "team-race-enroll"),
    organizations.remove(owner, org, target.id, { role: "member", joinedAt: target.joinedAt.toISOString(), enabled: true }, "team-race-remove"),
  ]);
  expect(removal.status).toBe("fulfilled");
  if (addition.status === "rejected") expect(addition.reason).toMatchObject({ status: 404 });
  expect(await prisma.teamMembership.count({ where: { organizationId: org, teamId: team.id, memberId: target.id } })).toBe(0);
  await expect(projects.getTeam(target.userId, org, team.id)).rejects.toMatchObject({ status: 404 });

  const coOwner = await addMember("owner");
  let write: Promise<unknown> | undefined;
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM organizations WHERE id=${org}::uuid FOR UPDATE`;
    write = projects.updateTeam(coOwner.userId, org, team.id, "Late write", team.name, "team-race-demotion").catch(error => error);
    await tx.membership.update({ where: { id: coOwner.id }, data: { role: "manager" } });
  });
  expect(await write).toMatchObject({ status: 403 });
  expect((await projects.getTeam(owner, org, team.id)).name).toBe(team.name);
  expect(await prisma.auditEvent.count({ where: { subjectKey: team.id, action: "team.updated" } })).toBe(0);

  const unavailable = await addMember();
  let enrollment: Promise<unknown> | undefined;
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM users WHERE id=${unavailable.userId}::uuid FOR UPDATE`;
    enrollment = projects.enroll(owner, org, team.id, unavailable.id, "team-race-disable").catch(error => error);
    await tx.user.update({ where: { id: unavailable.userId }, data: { disabledAt: new Date() } });
  });
  expect(await enrollment).toMatchObject({ status: 404 });
  expect(await prisma.teamMembership.count({ where: { organizationId: org, teamId: team.id, memberId: unavailable.id } })).toBe(0);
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
  await projects.grant(owner,org,project.id,target.id,"before-removal");await organizations.remove(owner,org,target.id,
    {role:"member",joinedAt:target.joinedAt.toISOString(),enabled:true},lifecycleRequest);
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
  const grantRequest=randomUUID(),removeRequest=randomUUID();await Promise.allSettled([projects.grant(owner,org,project.id,target.id,grantRequest),
    organizations.remove(owner,org,target.id,{role:"member",joinedAt:target.joinedAt.toISOString(),enabled:true},removeRequest)]);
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
  const updatedTeam=await mutate("patch",`/api/v1/organizations/${org}/teams/${made.body.team.id}`)
    .send({name:`HTTP renamed ${randomUUID()}`,expectedName:made.body.team.name}).expect(200);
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
  await mutate("delete",`/api/v1/organizations/${org}/projects/${project.body.project.id}/grants/${target.id}`).send({expectedGrantedAt:grant.body.grant.grantedAt}).expect(204);
  acting=manager;await mutate("post",`/api/v1/organizations/${org}/teams`).send({name:`Denied ${randomUUID()}`}).expect(403);
  await mutate("post",`/api/v1/organizations/${org}/projects`).send({projectKey:`DENIED-${randomUUID().slice(0,8)}`,title:"Denied"}).expect(403);
  acting=owner;
  await request(app).get(`/api/v1/organizations/${foreign}/teams`).set("Cookie","ws_access=fake").expect(404);
  acting="00000000-013b-4000-8000-000000000015";await request(app).get(`/api/v1/organizations/${org}/teams`).set("Cookie","ws_access=fake").expect(404);
});

it("archives through HTTP as an owner and hides archived content while keeping grant history",async()=>{
  acting=owner;
  const project=await projects.createProject(owner,org,`ARCH-${randomUUID().slice(0,8)}`,"Archive API","create");
  const member=await addMember("manager");
  await projects.grant(owner,org,project.id,member.id,"archive-grant");
  const collection=`/api/v1/organizations/${org}/projects`;
  const path=`${collection}/${project.id}`;
  await mutate("post",`${path}/tasks`).send({title:"Before archive"}).expect(201);
  acting=member.userId;
  try {
    await mutate("patch",path).send({archive:true}).expect(403);
  } finally {
    acting=owner;
  }
  expect((await prisma.project.findUniqueOrThrow({where:{id:project.id}})).archivedAt).toBeNull();
  const response=await mutate("patch",path).send({archive:true}).expect(200);
  expect((await prisma.project.findUniqueOrThrow({where:{id:project.id}})).archivedAt?.toISOString()).toBe(response.body.project.archivedAt);
  expect(await prisma.auditEvent.count({where:{subjectKey:project.id,action:"project.archived"}})).toBe(1);
  expect(await prisma.auditEvent.count({where:{subjectKey:project.id,action:"project.updated"}})).toBe(0);
  const get=(url:string)=>request(app).get(url).set("Cookie","ws_access=fake");
  await get(path).expect(404);
  await get(`${path}/tasks`).expect(404);
  await get(`${path}/grants`).expect(200);
  const listed=await get(collection).expect(200);
  expect(listed.body.data).not.toContainEqual(expect.objectContaining({id:project.id}));
});

it("rolls back a grant when its transactional audit insert fails",async()=>{
  const project=await projects.createProject(owner,org,`AUD-${randomUUID().slice(0,8)}`,"Audit atomicity","create"),target=await addMember();
  await expect(projects.grant(owner,org,project.id,target.id,null as unknown as string)).rejects.toThrow();
  expect(await prisma.projectMembership.count({where:{organizationId:org,projectId:project.id,memberId:target.id}})).toBe(0);
  expect(await prisma.auditEvent.count({where:{organizationId:org,subjectKey:project.id,action:"project.access_granted"}})).toBe(0);
});

it("enforces the milestone and task role matrix through versioned routes",async()=>{
  acting=owner;
  const project=await projects.createProject(owner,org,`WORK-${randomUUID().slice(0,8)}`,"Work API","create");
  const otherProject=await projects.createProject(owner,org,`OTHER-${randomUUID().slice(0,8)}`,"Other project","create");
  const managerMember=await addMember("manager"),member=await addMember("member"),auditorMember=await addMember("auditor");
  for(const target of [managerMember,member,auditorMember])await projects.grant(owner,org,project.id,target.id,`grant-${randomUUID()}`);
  const base=`/api/v1/organizations/${org}/projects/${project.id}`;
  const madeMilestone=await mutate("post",`${base}/milestones`).send({title:"Release",dueOn:"2027-01-31"}).expect(201);
  const milestoneId=madeMilestone.body.milestone.id;
  acting=managerMember.userId;
  await mutate("patch",`${base}/milestones/${milestoneId}`).send({title:"Release 2",dueOn:"2027-02-01"}).expect(200);
  const created=await mutate("post",`${base}/tasks`).send({title:"Manager task",assigneeId:member.id,milestoneId}).expect(201);
  await mutate("post",`${base}/tasks`).send({title:"Other member task",assigneeId:managerMember.id}).expect(201);
  await mutate("post",`${base}/tasks`).send({title:"Unassigned task"}).expect(201);
  expect(await prisma.activity.count({where:{taskId:created.body.task.id,kind:"task.created"}})).toBe(1);
  expect(await prisma.outboxEvent.count({where:{activity:{taskId:created.body.task.id},kind:"task.created"}})).toBe(1);
  const task=await request(app).get(`${base}/tasks?assigneeId=${member.id}&limit=1`).set("Cookie","ws_access=fake").expect(200);
  expect(task.body.data).toHaveLength(1);expect(task.body.data[0].version).toBe(1);
  expect((await request(app).get(`${base}/tasks?milestoneId=${milestoneId}`).set("Cookie","ws_access=fake").expect(200)).body.data).toHaveLength(1);
  expect((await request(app).get(`${base}/tasks?assigneeId=none`).set("Cookie","ws_access=fake").expect(200)).body.data).toHaveLength(1);
  acting=member.userId;
  await request(app).get(`${base}/milestones/${milestoneId}`).set("Cookie","ws_access=fake").expect(200);
  const memberTasks=await request(app).get(`${base}/tasks`).set("Cookie","ws_access=fake").expect(200);
  expect(memberTasks.body.data).toHaveLength(3);expect(memberTasks.body.data.some((x:{assigneeId:string|null})=>x.assigneeId===null)).toBe(true);expect(memberTasks.body.data.some((x:{assigneeId:string|null})=>x.assigneeId===managerMember.id)).toBe(true);
  await mutate("post",`${base}/tasks`).send({title:"Member forbidden"}).expect(403);
  await mutate("patch",`${base}/milestones/${milestoneId}`).send({title:"Member forbidden"}).expect(403);
  acting=auditorMember.userId;
  await request(app).get(`${base}/tasks/${task.body.data[0].id}`).set("Cookie","ws_access=fake").expect(200);
  expect((await request(app).get(`${base}/tasks`).set("Cookie","ws_access=fake").expect(200)).body.data).toHaveLength(3);
  await mutate("post",`${base}/milestones`).send({title:"Auditor forbidden"}).expect(403);
  await mutate("post",`${base}/tasks`).send({title:"Auditor forbidden"}).expect(403);
  await mutate("patch",`${base}/milestones/${milestoneId}`).send({title:"Auditor forbidden"}).expect(403);
  acting=owner;
  await projects.revoke(owner,org,project.id,member.id,`revoke-${randomUUID()}`);
  expect(await prisma.task.findUniqueOrThrow({where:{id:created.body.task.id},select:{assigneeId:true,version:true}})).toEqual({assigneeId:null,version:2});
  expect(await prisma.activity.count({where:{taskId:created.body.task.id,kind:"task.assignment_revoked",acceptedVersion:2}})).toBe(1);
  expect(await prisma.outboxEvent.count({where:{activity:{taskId:created.body.task.id},kind:"task.assignment_revoked"}})).toBe(1);
  await mutate("patch",`${base}/milestones/${milestoneId}`).send({description:"Unsupported field"}).expect(400);
  await mutate("post",`${base}/milestones`).send({title:"Missing CSRF"}).set("X-CSRF-Token","").expect(403);
  await request(app).get(`/api/v1/organizations/${foreign}/projects/${project.id}/tasks`).set("Cookie","ws_access=fake").expect(404);
  await request(app).get(`/api/v1/organizations/${org}/projects/${otherProject.id}/tasks/${created.body.task.id}`).set("Cookie","ws_access=fake").expect(404);
  const noAuth=createApp({postgres:async()=>true,redis:async()=>true,analytics:async()=>true},()=>true,{sessions:{authenticate:async()=>{throw new AuthenticationError();}},redis:{} as never,config:parsed.data,prisma} as unknown as AuthDependencies);
  await request(noAuth).get(`${base}/tasks`).expect(401);
});

it("validates task filters, paging, overdue work, assignees and subtask depth",async()=>{
  acting=owner;
  const project=await projects.createProject(owner,org,`FLT-${randomUUID().slice(0,8)}`,"Task filters","create");
  const active=await addMember("member");await projects.grant(owner,org,project.id,active.id,`grant-${randomUUID()}`);
  const base=`/api/v1/organizations/${org}/projects/${project.id}/tasks`;
  const old=await mutate("post",base).send({title:"Overdue",dueOn:"2020-01-01",assigneeId:active.id}).expect(201);
  const child=await mutate("post",base).send({title:"Child",parentId:old.body.task.id}).expect(201);
  await mutate("post",base).send({title:"Too deep",parentId:child.body.task.id}).expect(400);
  await mutate("post",base).send({title:"Bad assignee",assigneeId:owner}).expect(400);
  await mutate("post",base).send({title:"Bad ID",milestoneId:randomUUID()}).expect(404);
  await mutate("post",base).send({title:"Impossible date",dueOn:"2027-02-31"}).expect(400);
  const overdue=await request(app).get(`${base}?overdue=true&priority=MEDIUM&limit=1`).set("Cookie","ws_access=fake").expect(200);
  expect(overdue.body.data).toHaveLength(1);expect(overdue.body.data[0].id).toBe(old.body.task.id);
  expect((await request(app).get(`${base}?overdue=false`).set("Cookie","ws_access=fake").expect(200)).body.data.some((x:{id:string})=>x.id===old.body.task.id)).toBe(false);
  const first=await request(app).get(`${base}?limit=1`).set("Cookie","ws_access=fake").expect(200);
  const second=await request(app).get(`${base}?cursor=${first.body.nextCursor}&limit=1`).set("Cookie","ws_access=fake").expect(200);
  expect(second.body.data[0].id).not.toBe(first.body.data[0].id);
  await request(app).get(`${base}?status=INVALID`).set("Cookie","ws_access=fake").expect(400);
  await request(app).get(`${base}?limit=101`).set("Cookie","ws_access=fake").expect(400);
});

it("serializes task creation with project grant revocation",async()=>{
  acting=owner;
  const project=await projects.createProject(owner,org,`RACE-${randomUUID().slice(0,8)}`,"Task creation race","create");
  const target=await addMember("member");await projects.grant(owner,org,project.id,target.id,`grant-${randomUUID()}`);
  const path=`/api/v1/organizations/${org}/projects/${project.id}/tasks`;
  const [created]=await Promise.all([mutate("post",path).send({title:"Race task",assigneeId:target.id}),projects.revoke(owner,org,project.id,target.id,`revoke-${randomUUID()}`)]);
  expect([201,400,404],JSON.stringify(created.body)).toContain(created.status);
  expect(await prisma.task.count({where:{organizationId:org,projectId:project.id,assigneeId:target.id}})).toBe(0);
});

it("serializes task creation with organization membership removal",async()=>{
  acting=owner;
  const project=await projects.createProject(owner,org,`MEMR-${randomUUID().slice(0,8)}`,"Membership task race","create");
  const target=await addMember("member");await projects.grant(owner,org,project.id,target.id,`grant-${randomUUID()}`);
  const path=`/api/v1/organizations/${org}/projects/${project.id}/tasks`;
  const [created]=await Promise.all([mutate("post",path).send({title:"Membership race",assigneeId:target.id}),
    organizations.remove(owner,org,target.id,{role:"member",joinedAt:target.joinedAt.toISOString(),enabled:true},`remove-${randomUUID()}`)]);
  expect([201,400,404]).toContain(created.status);
  expect(await prisma.task.count({where:{organizationId:org,projectId:project.id,assigneeId:target.id}})).toBe(0);
});

it("rolls task creation back when its outbox write fails",async()=>{
  acting=owner;
  const project=await projects.createProject(owner,org,`FAIL-${randomUUID().slice(0,8)}`,"Outbox failure","create");
  const failingDb=new Proxy(prisma,{get(target,property){if(property==="$transaction")return(callback:(tx:Prisma.TransactionClient)=>Promise<unknown>)=>target.$transaction(tx=>callback(new Proxy(tx,{get(txTarget,txProperty){if(txProperty==="outboxEvent"){const model=Reflect.get(txTarget,txProperty,txTarget);return new Proxy(model,{get(modelTarget,method){if(method==="create")return()=>Promise.reject(new Error("injected outbox failure"));const value=Reflect.get(modelTarget,method,modelTarget);return typeof value==="function"?value.bind(modelTarget):value;}});}const value=Reflect.get(txTarget,txProperty,txTarget);return typeof value==="function"?value.bind(txTarget):value;}})));const value=Reflect.get(target,property,target);return typeof value==="function"?value.bind(target):value;}}) as PrismaClient;
  const outboxScope={organizationId:org,activity:{projectId:project.id}};
  const service=createWorkService(failingDb), before={tasks:await prisma.task.count({where:{organizationId:org,projectId:project.id}}),activity:await prisma.activity.count({where:{organizationId:org,projectId:project.id}}),outbox:await prisma.outboxEvent.count({where:outboxScope})};
  await expect(service.createTask(owner,org,project.id,{title:"Must roll back",description:"",status:"TODO",priority:"MEDIUM",dueOn:null,milestoneId:null,assigneeId:null,parentId:null})).rejects.toThrow("injected outbox failure");
  expect(await prisma.task.count({where:{organizationId:org,projectId:project.id}})).toBe(before.tasks);
  expect(await prisma.activity.count({where:{organizationId:org,projectId:project.id}})).toBe(before.activity);
  expect(await prisma.outboxEvent.count({where:outboxScope})).toBe(before.outbox);
});

it("separates owner grant searches from project writer discovery and binds page cursors", async () => {
  acting = owner;
  const p = await projects.createProject(owner, org, "DIR-" + randomUUID().slice(0, 8), "Directory", "create");
  const base = `/api/v1/organizations/${org}/projects/${p.id}`;
  const people = await Promise.all(["manager", "member", "auditor", "member", "member"].map(addMember));
  const [writer, reader, viewer, disabled, removed] = people;
  const search = randomUUID();
  await prisma.user.updateMany({ where: { id: { in: people.map(m => m.userId) } }, data: { displayName: search } });
  await prisma.user.update({ where: { id: disabled.userId }, data: { disabledAt: new Date() } });
  await prisma.membership.update({ where: { id: removed.id }, data: { removedAt: new Date() } });
  const candidates = `${base}/grant-candidates?search=${search}&limit=1`;
  const first = await get(candidates).expect(200);
  const second = await get(candidates + "&cursor=" + first.body.nextCursor).expect(200);
  expect(second.body.data[0].memberId > first.body.data[0].memberId).toBe(true);
  for (const m of [disabled, removed, await prisma.membership.findFirstOrThrow({ where: { organizationId: foreign } })]) {
    await mutate("post", base + "/grants").send({ membershipId: m.id }).expect(404);
  }
  for (const m of [writer, reader, viewer]) await projects.grant(owner, org, p.id, m.id, "grant");
  expect((await get(candidates).expect(200)).body.data).toEqual([]);
  const path = `${base}/assignees?search=${search}&limit=1`;
  const start = await get(path).expect(200);
  const cursor = start.body.nextCursor;
  expect(cursor).toBeTruthy();
  for (const url of [candidates, path.replace(p.id, randomUUID()), path.replace(org, foreign),
    path.replace("limit=1", "limit=2"), path.replace(search, "other"), path.replace("assignees", "grants")]) {
    await get(url + "&cursor=" + cursor).expect(400);
  }
  await get(path + "&cursor=bad").expect(400);
  try {
    acting = writer.userId;
    const end = await get(path + "&cursor=" + cursor).expect(200);
    expect([...start.body.data, ...end.body.data]).toEqual([writer, reader].sort((a,b) => a.id.localeCompare(b.id))
      .map(m => ({ memberId: m.id, role: m.role, displayName: search })));
    expect(end.body.nextCursor).toBeNull();
    await get(base + "/grants").expect(403);
    await get(candidates).expect(403);
    await mutate("post", base + "/grants").send({ membershipId: reader.id }).expect(403);
    await get(path.replace(org, foreign)).expect(404);
    await get(path.replace(p.id, randomUUID())).expect(404);
    for (const m of [reader, viewer]) { acting = m.userId; await get(path).expect(403); }
    acting = platform;
    await get(path).expect(404);
    await get(candidates).expect(404);
  } finally { acting = owner; }
});

it("serializes duplicate writes, rolls back cleanup on audit failure and rejects obsolete grant reviews", async () => {
  acting = owner;
  const p = await projects.createProject(owner, org, "REV-" + randomUUID().slice(0, 8), "Reviews", "create");
  const m = await addMember();
  const path = `/api/v1/organizations/${org}/projects/${p.id}`;
  const grants = await Promise.all([1, 2].map(() => mutate("post", path + "/grants").send({ membershipId: m.id })));
  expect(grants.map(r => r.status).sort()).toEqual([201, 409]);
  const expectedGrantedAt = grants.find(r => r.status === 201)!.body.grant.grantedAt;
  const task = (await mutate("post", path + "/tasks").send({ title: "Preserve", assigneeId: m.id }).expect(201)).body.task;
  await expect(projects.revoke(owner, org, p.id, m.id, null as unknown as string, new Date(expectedGrantedAt))).rejects.toThrow();
  expect(await prisma.task.findUnique({ where: { id: task.id } })).toMatchObject({ version: 1, assigneeId: m.id });
  expect(await prisma.activity.count({ where: { taskId: task.id } })).toBe(1);
  const url = path + "/grants/" + m.id;
  await mutate("delete", url).send({}).expect(400);
  const revoke = () => mutate("delete", url).send({ expectedGrantedAt });
  expect((await Promise.all([revoke(), revoke()])).map(r => r.status).sort()).toEqual([204, 409]);
  await projects.grant(owner, org, p.id, m.id, "restore");
  await revoke().expect(409);
  await projects.getProject(m.userId, org, p.id);
  expect(await prisma.auditEvent.count({ where: { subjectKey: p.id, action: "project.access_revoked" } })).toBe(1);
  expect(await prisma.task.findUnique({ where: { id: task.id } })).toMatchObject({ version: 2, assigneeId: null });
});

it("rechecks owner demotion and disabled targets when granting, assigning and reopening", async () => {
  const p = await projects.createProject(owner, org, "LOCK-" + randomUUID().slice(0, 8), "Locks", "create");
  const co = await addMember("owner");
  const m = await addMember();
  let pending: Promise<unknown> | undefined;
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM organizations WHERE id=${org}::uuid FOR UPDATE`;
    pending = projects.grant(co.userId, org, p.id, m.id, "demoted").catch(error => error);
    await tx.membership.update({ where: { id: co.id }, data: { role: "manager" } });
  });
  expect(await pending).toMatchObject({ status: 403 });
  async function disableDuring(write: () => Promise<unknown>, status: number) {
    await prisma.$transaction(async tx => {
      await tx.user.update({ where: { id: m.userId }, data: { disabledAt: new Date() } });
      pending = write().catch(error => error);
      await tx.$queryRaw`SELECT 1 FROM pg_sleep(0.1)`;
    });
    expect(await pending).toMatchObject({ status });
    await prisma.user.update({ where: { id: m.userId }, data: { disabledAt: null } });
  }
  await disableDuring(() => projects.grant(owner, org, p.id, m.id, "disabled"), 404);
  await projects.grant(owner, org, p.id, m.id, "enabled");
  const work = createWorkService(prisma);
  const input = { title: "Locked", description: "", priority: "MEDIUM", status: "DONE", assigneeId: m.id,
    milestoneId: null, dueOn: null, parentId: null } as const;
  await disableDuring(() => work.createTask(owner, org, p.id, input), 400);
  const task = await work.createTask(owner, org, p.id, input);
  await disableDuring(() => work.updateTask(owner, org, p.id, task.id, 1, { status: "TODO" }), 400);
  expect(await work.getTask(owner, org, p.id, task.id)).toMatchObject({ version: 1, status: "DONE", assigneeId: m.id });
});

it("binds work cursors to the organization, project, collection, filters and page size", async () => {
  acting = owner;
  const project = await projects.createProject(owner, org, `PAGES-${randomUUID().slice(0, 8)}`, "Work pages", "create");
  const another = await projects.createProject(owner, org, `OTHER-${randomUUID().slice(0, 8)}`, "Other pages", "create");
  const base = `/api/v1/organizations/${org}/projects/${project.id}`;
  const otherBase = `/api/v1/organizations/${org}/projects/${another.id}`;
  const read = (path: string) => request(app).get(path).set("Cookie", "ws_access=fake");
  const milestone = await mutate("post", `${base}/milestones`).send({ title: "Release" }).expect(201);
  await mutate("post", `${base}/milestones`).send({ title: "Follow-up" }).expect(201);
  await mutate("patch", `${base}/milestones/${milestone.body.milestone.id}`).send({ dueOn: "2027-02-29" }).expect(400);
  await read(`${otherBase}/milestones/${milestone.body.milestone.id}`).expect(404);
  const firstMilestone = await read(`${base}/milestones?limit=1`).expect(200);
  const milestoneCursor = firstMilestone.body.nextCursor;
  expect(milestoneCursor).toEqual(expect.any(String));
  const secondMilestone = await read(`${base}/milestones?limit=1&cursor=${milestoneCursor}`).expect(200);
  expect(secondMilestone.body.data[0].id > firstMilestone.body.data[0].id).toBe(true);
  expect(secondMilestone.body.nextCursor).toBeNull();
  for (const path of [
    `${otherBase}/milestones?limit=1`, `${base}/milestones?limit=2`, `${base}/tasks?limit=1`,
    `/api/v1/organizations/${foreign}/projects/${project.id}/milestones?limit=1`,
  ]) await read(`${path}&cursor=${milestoneCursor}`).expect(400);

  const managerMember = await addMember("manager");
  await projects.grant(owner, org, project.id, managerMember.id, "grant");
  const parent = (await mutate("post", `${base}/tasks`).send({ title: "Parent" }).expect(201)).body.task;
  const children = [];
  for (const title of ["Child one", "Child two"]) {
    const created = await mutate("post", `${base}/tasks`).send({
      title, parentId: parent.id, milestoneId: milestone.body.milestone.id, assigneeId: managerMember.id,
      priority: "HIGH", dueOn: "2020-01-02",
    }).expect(201);
    children.push(created.body.task.id);
  }
  const filters = `status=TODO&priority=HIGH&overdue=true&parentId=${parent.id}&milestoneId=${milestone.body.milestone.id}&assigneeId=${managerMember.id}&limit=1`;
  const first = (await read(`${base}/tasks?${filters}`).expect(200)).body;
  expect(first.data[0].assignee.member.user.displayName).toBe("Synthetic");
  await mutate("patch", `${base}/tasks/${first.data[0].id}`).send({ expectedVersion: 1, priority: "LOW" }).expect(200);
  const second = (await read(`${base}/tasks?${filters}&cursor=${first.nextCursor}`).expect(200)).body;
  expect([first.data[0].id, second.data[0].id]).toEqual(children.sort());
  expect(second.nextCursor).toBeNull();
  await read(`${base}/tasks?${filters.replace("overdue=true", "overdue=false")}&cursor=${first.nextCursor}`).expect(400);
  await read(`${base}/tasks?${filters}&cursor=${parent.id}`).expect(400);
  acting = managerMember.userId;
  await read(`${base}/tasks?${filters}&cursor=${first.nextCursor}`).expect(200);
  acting = owner;
  await projects.revoke(owner, org, project.id, managerMember.id, "revoke");
  acting = managerMember.userId;
  await read(`${base}/tasks?${filters}&cursor=${first.nextCursor}`).expect(404);
});

it("enforces subtask relationships and writes ordinary versioned activity and outbox events", async () => {
  acting = owner;
  const project = await projects.createProject(owner, org, `SUB-${randomUUID().slice(0, 8)}`, "Subtasks", "create");
  const other = await projects.createProject(owner, org, `OTHER-${randomUUID().slice(0, 8)}`, "Other subtasks", "create");
  const member = await addMember();
  await projects.grant(owner, org, project.id, member.id, "grant");
  const base = `/api/v1/organizations/${org}/projects/${project.id}/tasks`;
  const parent = (await mutate("post", base).send({ title: "Parent" }).expect(201)).body.task;
  await mutate("post", `/api/v1/organizations/${org}/projects/${other.id}/tasks`)
    .send({ title: "Foreign child", parentId: parent.id }).expect(404);
  const child = (await mutate("post", base).send({ title: "Subtask", parentId: parent.id, assigneeId: member.id }).expect(201)).body.task;
  await mutate("patch", `${base}/${child.id}`).send({ expectedVersion: 1, parentId: null }).expect(400);
  acting = member.userId;
  await mutate("post", base).send({ title: "Member child", parentId: parent.id }).expect(403);
  await mutate("patch", `${base}/${child.id}`).send({ expectedVersion: 1, priority: "HIGH" }).expect(403);
  await mutate("patch", `${base}/${child.id}`).send({ expectedVersion: 1, status: "DONE" }).expect(200);
  const stored = await prisma.task.findUniqueOrThrow({ where: { id: child.id } });
  expect(stored).toMatchObject({ parentId: parent.id, status: "DONE", version: 2 });
  expect(await prisma.task.findUniqueOrThrow({ where: { id: parent.id } })).toMatchObject({ status: "TODO", version: 1 });
  const history = await prisma.activity.findMany({ where: { taskId: child.id }, orderBy: { acceptedVersion: "asc" } });
  expect(history.map(row => row.acceptedVersion)).toEqual([1, 2]);
  expect(history[0].delta).toMatchObject({ parentId: parent.id });
  expect(await prisma.outboxEvent.count({ where: { activity: { taskId: child.id } } })).toBe(2);
  acting = owner;
});
