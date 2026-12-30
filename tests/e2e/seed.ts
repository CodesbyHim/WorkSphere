import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../services/api/src/generated/prisma/client.js";
import { seedFixtures } from "../../services/api/prisma/fixtures.js";
import { hashPassword } from "../../services/api/src/identity/password.js";
import { localDatabase } from "../../services/api/prisma/targets.js";
import { createProjectService } from "../../services/api/src/projects/service.js";
import { createWorkService } from "../../services/api/src/work/service.js";

const id = (n: number) => `00000000-013b-4000-8000-${String(n).padStart(12, "0")}`;
async function main() {
const url = localDatabase(process.env.TEST_DATABASE_URL, ["worksphere_test"]);
if (url.port !== process.env.POSTGRES_PORT || !process.env.E2E_PASSWORD) throw new Error("Expected isolated browser fixture target");
await seedFixtures(url.href);
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.href }) });
try {
  const passwordHash = await hashPassword(process.env.E2E_PASSWORD);
  await db.user.updateMany({ data: { passwordHash } });
  const administration = await db.organization.create({ data: {
    id: id(3), name: "Administration fixture", slug: "administration-fixture",
  } });
  const transferOwner = await db.user.create({ data: {
    normalizedEmail: "transfer-owner@example.test", displayName: "Transfer owner", passwordHash,
  } });
  const workflowOwner = await db.user.create({ data: {
    normalizedEmail: "workflow-owner@example.test", displayName: "Workflow owner", passwordHash,
  } });
  await db.membership.createMany({ data: [
    { organizationId: id(1), userId: workflowOwner.id, role: "owner" },
    { organizationId: administration.id, userId: id(11), role: "owner" },
    { organizationId: administration.id, userId: transferOwner.id, role: "owner" },
    { organizationId: administration.id, userId: id(13), role: "member" },
    { organizationId: administration.id, userId: id(14), role: "auditor" },
    { organizationId: administration.id, userId: id(12), role: "member" },
  ] });
  // Independent ownership-transfer tenants prevent cross-file demotion leakage.
  for (const [number, name] of [[5, "Audit transfer fixture"], [6, "Recovery transfer fixture"]] as const) {
    await db.organization.create({ data: { id: id(number), name, slug: `transfer-fixture-${number}` } });
    await db.membership.createMany({ data: [
      { organizationId: id(number), userId: transferOwner.id, role: "owner" },
      { organizationId: id(number), userId: id(11), role: "owner" },
    ] });
  }
  // Platform identity remains independent from tenant membership and grants.
  await db.user.create({ data: {
    id: id(17), normalizedEmail: "platform-member@example.test", displayName: "Platform member", passwordHash,
    platformAdmin: true,
  } });
  await db.membership.create({ data: { organizationId: id(2), userId: id(17), role: "member" } });
  await db.project.createMany({ data: [
    { id: id(850), organizationId: id(1), projectKey: "ACCESS-RECOVERY", title: "Access recovery fixture" },
    { id: id(851), organizationId: id(1), projectKey: "ARCHIVED-RECOVERY", title: "Archived recovery fixture",
      createdAt: new Date("2026-01-01"), archivedAt: new Date("2026-02-01") },
  ] });
  const teamWorkspace = await db.organization.create({ data: {
    id: id(4), name: "Team workspace", slug: "team-workspace",
  } });
  await db.membership.createMany({ data: [
    { id: id(121), organizationId: teamWorkspace.id, userId: id(11), role: "owner" },
    { id: id(122), organizationId: teamWorkspace.id, userId: id(12), role: "member" },
    { id: id(123), organizationId: teamWorkspace.id, userId: transferOwner.id, role: "owner" },
  ] });
  const teamCandidates = Array.from({ length: 26 }, (_, i) => ({
    userId: id(200 + i), membershipId: id(300 + i), displayName: i === 25 ? "Later candidate" : `Candidate ${i + 1}`,
  }));
  await db.user.createMany({ data: teamCandidates.map(({ userId, displayName }, i) => ({
    id: userId, normalizedEmail: `team-candidate-${i + 1}@example.test`, displayName, passwordHash,
  })) });
  await db.membership.createMany({ data: teamCandidates.map(({ userId, membershipId }) => ({
    id: membershipId, userId, organizationId: teamWorkspace.id, role: "member",
  })) });
  await db.team.create({ data: {
    id: id(43), organizationId: teamWorkspace.id, name: "Permissions roster", canonicalName: "permissions roster",
  } });
  for (const memberId of [id(23), id(25)]) {
    await db.projectMembership.create({ data: { organizationId: id(1), projectId: id(61), memberId } });
  }
  const user = await db.user.create({ data: { normalizedEmail: "assigned@example.test", displayName: "Assigned member", passwordHash } });
  const member = await db.membership.create({ data: { organizationId: id(1), userId: user.id, role: "member" } });
  await db.projectMembership.create({ data: { organizationId: id(1), projectId: id(61), memberId: member.id } });
  await db.task.createMany({ data: [
    { id: id(84), organizationId: id(1), projectId: id(61), title: "Assigned task", assigneeId: member.id },
    { id: id(85), organizationId: id(1), projectId: id(61), title: "Assigned workspace task", assigneeId: member.id },
  ] });
  const revokedUser = await db.user.create({ data: { normalizedEmail: "revoked@example.test", displayName: "Revocation recipient", passwordHash } });
  const revokedMember = await db.membership.create({ data: { organizationId: id(1), userId: revokedUser.id, role: "member" } });
  await db.projectMembership.create({ data: { organizationId: id(1), projectId: id(61), memberId: revokedMember.id } });
  const membershipRevokedUser = await db.user.create({ data: { normalizedEmail: "membership-revoked@example.test", displayName: "Membership revocation recipient", passwordHash } });
  const membershipRevokedMember = await db.membership.create({ data: { organizationId: id(1), userId: membershipRevokedUser.id, role: "member" } });
  await db.projectMembership.create({ data: { organizationId: id(1), projectId: id(61), memberId: membershipRevokedMember.id } });
  const reminderUser = await db.user.create({ data: { normalizedEmail: "reminder@example.test", displayName: "Reminder recipient", passwordHash } });
  const reminderMember = await db.membership.create({ data: { organizationId: id(1), userId: reminderUser.id, role: "member" } });
  await db.projectMembership.create({ data: { organizationId: id(1), projectId: id(61), memberId: reminderMember.id } });
  const projectService = createProjectService(db);
  const workService = createWorkService(db);
  const workDirectory = await db.project.create({ data: {
    id: id(710), organizationId: id(1), projectKey: "WORK-DIRECTORY", title: "Project work directory",
  } });
  for (const role of ["owner", "auditor"] as const) {
    const user = await db.user.create({ data: {
      normalizedEmail: `work-directory-${role}@example.test`, displayName: `Work directory ${role}`, passwordHash,
    } });
    const member = await db.membership.create({ data: { organizationId: id(1), userId: user.id, role } });
    await db.projectMembership.create({ data: { organizationId: id(1), projectId: workDirectory.id, memberId: member.id } });
  }
  await db.milestone.createMany({ data: Array.from({ length: 26 }, (_, i) => ({
    id: id(720 + i), organizationId: id(1), projectId: workDirectory.id,
    title: i === 25 ? "Later milestone" : `Milestone ${i + 1}`,
  })) });
  await db.task.createMany({ data: Array.from({ length: 22 }, (_, i) => ({
    id: id(750 + i), organizationId: id(1), projectId: workDirectory.id, title: `Directory task ${i + 1}`,
    dueOn: new Date("2020-01-01"), priority: "HIGH" as const, milestoneId: id(745),
  })) });
  const analyticsProject = await projectService.createProject(id(11), id(1), "ANALYTICS-E2E", "Analytics journey", "analytics-e2e-seed");
  await projectService.grant(id(11), id(1), analyticsProject.id, id(23), "analytics-e2e-seed");
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const yesterday = new Date(today.getTime() - 86_400_000);
  const tomorrow = new Date(today.getTime() + 86_400_000);
  const completedWithHistory = await workService.createTask(id(11), id(1), analyticsProject.id, {
    title: "Analytics completed on time", description: "", status: "TODO", priority: "MEDIUM",
    dueOn: tomorrow, milestoneId: null, assigneeId: id(21), parentId: null,
  });
  await workService.updateTask(id(11), id(1), analyticsProject.id, completedWithHistory.id, 1, { status: "IN_PROGRESS" });
  await workService.updateTask(id(11), id(1), analyticsProject.id, completedWithHistory.id, 2, { status: "DONE" });
  await workService.createTask(id(11), id(1), analyticsProject.id, {
    title: "Analytics completed late", description: "", status: "DONE", priority: "MEDIUM",
    dueOn: yesterday, milestoneId: null, assigneeId: id(21), parentId: null,
  });
  await workService.createTask(id(11), id(1), analyticsProject.id, {
    title: "Analytics overdue open", description: "", status: "TODO", priority: "MEDIUM",
    dueOn: yesterday, milestoneId: null, assigneeId: null, parentId: null,
  });
  await workService.createTask(id(11), id(1), analyticsProject.id, {
    title: "Analytics open without due date", description: "", status: "TODO", priority: "MEDIUM",
    dueOn: null, milestoneId: null, assigneeId: null, parentId: null,
  });
  await db.auditEvent.createMany({data:Array.from({length:55},(_,index)=>({
    id:id(1_000+index),organizationId:id(1),actorKind:"member",actorMemberId:id(21),
    action:"project.updated",subjectType:"project",subjectKey:id(61),requestId:`synthetic-audit-page-${index}`,
    occurredAt:new Date(Date.now()+index),detail:{ignoredFixtureValue:"not projected"},
  }))});
} finally { await db.$disconnect(); }
}
void main();
