import {
  deleteMemberRosterEntries, deleteReviewedTeamMember, endMemberActiveGrants, endReviewedProjectGrant,
  findActiveTargetMember, findMemberActiveGrants, findProjectActor, findProjectGrant, findScopedProject, findScopedTeam,
  findScopedTeamId, findTeamMember, insertProject, insertProjectGrant, insertTeamMember, personFields, restoreProjectGrant, teamFields,
} from "./repository.js";
import { assignedRows, dashboardSnapshot, grantedProjects, literalSearch } from "./dashboard-repository.js";
import type { Prisma, PrismaClient, TaskStatus } from "../generated/prisma/client.js";
import { insertAuditEvent } from "../audit/repository.js";
import { hasOrganizationPermission } from "../authorization/policy.js";
import { lockMemberAccounts } from "../authorization/organization.js";
import { authorizeProjectAccess } from "../authorization/project.js";
import { ProjectError } from "./errors.js";
import { lockActiveOrganization } from "../organizations/repository.js";
import { insertOutboxEvent } from "../outbox/write-repository.js";
import { clearTaskAssignment, findOpenAssignedTasks, insertTaskActivity } from "../work/repository.js";

type DirectoryPage = { after?: string; limit: number; search: string };

const toTeam = ({ _count, ...team }: Prisma.TeamGetPayload<{ select: typeof teamFields }>) =>
  ({ ...team, rosterCount: _count.memberships });


function visibleOrganization(userId: string, role?: "owner"): Prisma.OrganizationWhereInput {
  return { archivedAt: null, memberships: { some: { userId, role, removedAt: null, user: { disabledAt: null } } } };
}

const contains = literalSearch;

type Db = PrismaClient | Prisma.TransactionClient;
const missing = () => new ProjectError(404, "NOT_FOUND", "Resource not found.");
const denied = () => new ProjectError(403, "FORBIDDEN", "Access denied.");
const conflict = () => new ProjectError(409, "CONFLICT", "Operation conflicts with current state.");
const teamNameConflict = () => new ProjectError(409, "TEAM_NAME_TAKEN", "A team with this name already exists.");
const teamChanged = () => new ProjectError(409, "TEAM_CHANGED", "The team name changed. Review the current name before trying again.");
const canon = (v: string) => v.trim().toLowerCase();
const key = (v: string) => v.trim().toUpperCase();

export function createProjectService(db: PrismaClient) {
  async function lock(tx: Prisma.TransactionClient, org: string) {
    if (!await lockActiveOrganization(tx, org)) throw missing();
  }
  async function actor(tx: Db, user: string, org: string, permission?: "teams.manage" | "projects.create" | "projects.archive" | "project_grants.manage") {
    const m = await findProjectActor(tx, org, user);
    if (!m) throw missing(); if (permission && !hasOrganizationPermission(m.role, permission)) throw denied(); return m;
  }
  async function lockedActor(tx: Prisma.TransactionClient, user: string, org: string, targetId?: string,
    permission: "teams.manage" | "project_grants.manage" | "projects.create" = "teams.manage") {
    await lock(tx, org);
    const current = await actor(tx, user, org, permission);
    await lockMemberAccounts(tx, org, current.id, targetId);
    return actor(tx, user, org, permission);
  }
  async function team(tx: Db, organizationId: string, id: string, organization?: Prisma.OrganizationWhereInput) {
    const row = await findScopedTeam(tx, organizationId, id, organization);
    if (!row) throw missing();
    return toTeam(row);
  }
  async function requireTeam(tx: Db, organizationId: string, id: string) {
    const row = await findScopedTeamId(tx, organizationId, id);
    if (!row) throw missing();
  }
  async function project(tx: Db, org: string, id: string) {
    const p = await findScopedProject(tx, org, id);
    if (!p) throw missing(); return p;
  }
  async function audit(tx: Prisma.TransactionClient, org: string, member: string, user: string, req: string, action: string, type: string, id: string, detail: object = {}) {
    await insertAuditEvent(tx, { organizationId: org, actorKind: "member", actorMemberId: member, actorUserId: null,
      requestId: req, action, subjectType: type, subjectKey: id, detail });
  }
  async function unassignOpenTasks(tx: Prisma.TransactionClient, org: string, projectId: string, memberId: string, actorMemberId: string) {
    const tasks = await findOpenAssignedTasks(tx, org, projectId, memberId);
    for (const task of tasks) {
      const version = task.version + 1;
      await clearTaskAssignment(tx, task.id, version, new Date());
      const activity = await insertTaskActivity(tx, { organizationId: org, projectId, taskId: task.id, actorKind: "member",
        actorMemberId, kind: "task.assignment_revoked", acceptedVersion: version, delta: { assigneeId: { old: memberId, new: null } } });
      await insertOutboxEvent(tx, { organizationId: org, activityId: activity.id, kind: "task.assignment_revoked",
        payload: { taskId: task.id, version } });
    }
    return tasks.length;
  }
  return {
    async createTeam(user: string, org: string, name: string, req: string) {
      try {
        return await db.$transaction(async tx => {
          const a = await lockedActor(tx, user, org);
          const n = name.trim();
          const row = await tx.team.create({
            data: { organizationId: org, name: n, canonicalName: canon(n) },
            select: teamFields,
          });
          await audit(tx, org, a.id, user, req, "team.created", "team", row.id, { name: row.name });
          return toTeam(row);
        });
      } catch (e) {
        if ((e as { code?: string }).code === "P2002") throw teamNameConflict();
        throw e;
      }
    },
    async listTeams(user: string, org: string, { after, limit, search }: DirectoryPage) {
      await actor(db, user, org);
      const rows = await db.team.findMany({
        where: { organizationId: org, archivedAt: null, organization: visibleOrganization(user),
          id: { gt: after }, ...(search && { name: contains(search) }) },
        orderBy: { id: "asc" }, take: limit + 1, select: teamFields,
      });
      return rows.map(toTeam);
    },
    async getTeam(user: string, org: string, id: string) {
      return team(db, org, id, visibleOrganization(user));
    },
    async updateTeam(user: string, org: string, id: string, name: string, expectedName: string, req: string) {
      try {
        return await db.$transaction(async tx => {
          const a = await lockedActor(tx, user, org);
          const old = await team(tx, org, id);
          const n = name.trim();
          if (old.name !== expectedName) throw teamChanged();
          if (old.name === n) return old;
          const row = await tx.team.update({
            where: { id, organizationId: org, archivedAt: null, name: expectedName },
            data: { name: n, canonicalName: canon(n) },
            select: teamFields,
          });
          await audit(tx, org, a.id, user, req, "team.updated", "team", id, { previousName: old.name, name: n });
          return toTeam(row);
        });
      } catch (e) {
        if ((e as { code?: string }).code === "P2002") throw teamNameConflict();
        if ((e as { code?: string }).code === "P2025") throw teamChanged();
        throw e;
      }
    },
    async enroll(user: string, org: string, teamId: string, memberId: string, req: string) {
      try {
        return await db.$transaction(async tx => {
          const a = await lockedActor(tx, user, org, memberId);
          await requireTeam(tx, org, teamId);
          const member = await findActiveTargetMember(tx, org, memberId);
          if (!member) throw missing();
          const row = await insertTeamMember(tx, { organizationId: org, teamId, memberId });
          await audit(tx, org, a.id, user, req, "team.member_enrolled", "team_membership", teamId, { membershipId: memberId });
          return row;
        });
      } catch (e) {
        if ((e as { code?: string }).code === "P2002") {
          throw new ProjectError(409, "TEAM_MEMBER_EXISTS", "This member is already on the team.");
        }
        throw e;
      }
    },
    async roster(user: string, org: string, teamId: string, { after, limit, search }: DirectoryPage) {
      await actor(db, user, org);
      await requireTeam(db, org, teamId);
      const rows = await db.teamMembership.findMany({
        where: {
          organizationId: org, teamId, memberId: { gt: after },
          team: { archivedAt: null, organization: visibleOrganization(user) },
          member: { removedAt: null, ...(search && { user: { displayName: contains(search) } }) },
        },
        orderBy: { memberId: "asc" }, take: limit + 1,
        select: { memberId: true, joinedAt: true, member: { select: { id: true, role: true, user: { select: personFields } } } },
      });
      return rows.map(({ member: { user, ...member }, ...row }) =>
        ({ ...row, member: { ...member, enabled: user.disabledAt === null, user: { displayName: user.displayName } } }));
    },
    async eligibleTeamMembers(user: string, org: string, teamId: string, { after, limit, search }: DirectoryPage) {
      await actor(db, user, org, "teams.manage");
      await requireTeam(db, org, teamId);
      return db.membership.findMany({
        where: {
          organizationId: org, removedAt: null, id: { gt: after },
          organization: { ...visibleOrganization(user, "owner"), teams: { some: { id: teamId, archivedAt: null } } },
          user: { disabledAt: null, ...(search && { displayName: contains(search) }) },
          teamMemberships: { none: { organizationId: org, teamId } },
        },
        orderBy: { id: "asc" }, take: limit + 1,
        select: { id: true, role: true, user: { select: { displayName: true } } },
      });
    },
    async unenroll(user: string, org: string, teamId: string, memberId: string, req: string, expectedJoinedAt?: Date) {
      return db.$transaction(async tx => {
        const a = await lockedActor(tx, user, org);
        await requireTeam(tx, org, teamId);
        const scope = { organizationId: org, teamId, memberId };
        const removed = await deleteReviewedTeamMember(tx, scope, expectedJoinedAt);
        if (!removed.count) {
          if (expectedJoinedAt && await findTeamMember(tx, scope)) {
            throw new ProjectError(409, "TEAM_ROSTER_CHANGED", "Team membership changed. Review the roster before removing this member.");
          }
          throw missing();
        }
        await audit(tx, org, a.id, user, req, "team.member_removed", "team_membership", teamId, { membershipId: memberId });
      });
    },
    async createProject(user: string, org: string, projectKey: string, title: string, req: string) {
      try {
        return await db.$transaction(async tx => {
          const a = await lockedActor(tx, user, org, undefined, "projects.create");
          const p = await insertProject(tx, { organizationId: org, projectKey: key(projectKey), title: title.trim() });
          await insertProjectGrant(tx, { organizationId: org, projectId: p.id, memberId: a.id });
          await audit(tx, org, a.id, user, req, "project.created", "project", p.id,
            { projectKey: p.projectKey, title: p.title, creatorGranted: true });
          return p;
        });
      } catch (e) {
        if ((e as { code?: string }).code === "P2002") throw conflict();
        throw e;
      }
    },
    async administration(user: string, org: string, { after, limit, search }: DirectoryPage) {
      const rows = await db.$transaction(async tx => {
        const a = await actor(tx, user, org, "project_grants.manage");
        const projects = await tx.project.findMany({
          where: { organizationId: org, organization: visibleOrganization(user, "owner"),
            id: { gt: after }, ...(search && { title: contains(search) }) },
          orderBy: { id: "asc" }, take: limit + 1,
          select: { id: true, title: true, archivedAt: true, memberships: {
            where: { organizationId: org, memberId: a.id, endedAt: null, member: { removedAt: null, user: { disabledAt: null } } },
            select: { memberId: true },
          } },
        });
        return projects.map(({ memberships, ...p }) => ({ ...p, hasActiveGrant: memberships.length > 0 }));
      }, { isolationLevel: "RepeatableRead" });
      // Match audit readers: discard snapshots if current administrative authority was lost.
      await actor(db, user, org, "project_grants.manage");
      return rows;
    },
    async dashboard(user: string, org: string) {
      return db.$transaction(async tx => dashboardSnapshot(tx, org, await actor(tx, user, org)),
        { isolationLevel: "RepeatableRead" });
    },
    async assignedTasks(user: string, org: string, page: DirectoryPage & { status?: TaskStatus }) {
      const member = await actor(db, user, org);
      return assignedRows(db, org, member.id, page);
    },
    async listProjects(user: string, org: string, cursor?: string, limit = 50, search = "") {
      const member = await actor(db, user, org);
      return db.project.findMany({ where: { ...grantedProjects(org, member.id), id: cursor ? { gt: cursor } : undefined,
        OR: search ? [{ title: contains(search) }, { projectKey: contains(search) }] : undefined },
        orderBy: { id: "asc" }, take: limit + 1,
        select: { id: true, organizationId: true, projectKey: true, title: true, createdAt: true } });
    },
    async getProject(user:string,org:string,id:string) {const a=await actor(db,user,org);const p=await db.project.findFirst({where:{organizationId:org,id,archivedAt:null,memberships:{some:{organizationId:org,memberId:a.id,endedAt:null,member:{removedAt:null}}}},select:{id:true,organizationId:true,projectKey:true,title:true,createdAt:true}});if(!p)throw missing();return p;},
    async updateProject(user:string,org:string,id:string,changes:{title?:string;archived?:boolean},req:string) {return db.$transaction(async tx=>{await lock(tx,org);const {membership:a,project:p}=await authorizeProjectAccess(tx,user,org,id,changes.archived?"archive":"write");const row=await tx.project.update({where:{id:p.id},data:{...(changes.title?{title:changes.title.trim()}:{}),...(changes.archived?{archivedAt:new Date()}: {})},select:{id:true,organizationId:true,projectKey:true,title:true,createdAt:true,archivedAt:true}});await audit(tx,org,a.id,user,req,changes.archived?"project.archived":"project.updated","project",id,{...(changes.title?{title:changes.title}:{}),...(changes.archived?{archived:true}:{})});return row;});},
    async grant(user: string, org: string, projectId: string, memberId: string, req: string) {
      return db.$transaction(async tx => {
        const a = await lockedActor(tx, user, org, memberId, "project_grants.manage");
        await project(tx, org, projectId);
        const target = await findActiveTargetMember(tx, org, memberId);
        if (!target) throw missing();
        const scope = { organizationId: org, projectId, memberId };
        const prior = await findProjectGrant(tx, scope);
        if (prior?.endedAt === null) throw conflict();
        // Keep a distinct review timestamp even for an immediate revoke/regrant.
        const row = prior
          ? await restoreProjectGrant(tx, scope, new Date(Math.max(Date.now(), prior.grantedAt.getTime() + 1)))
          : await insertProjectGrant(tx, scope);
        await audit(tx, org, a.id, user, req, "project.access_granted", "project_membership", projectId, { membershipId: memberId });
        return { projectId, memberId, active: true, grantedAt: row.grantedAt };
      });
    },
    async grants(user: string, org: string, projectId: string,
      { after, limit, search }: DirectoryPage = { limit: 50, search: "" }, active = false) {
      await actor(db, user, org, "project_grants.manage");
      if (!await db.project.findFirst({ where: { organizationId: org, id: projectId }, select: { id: true } })) throw missing();
      const rows = await db.projectMembership.findMany({
        where: { organizationId: org, projectId, memberId: { gt: after }, endedAt: active ? null : undefined,
          project: { organization: visibleOrganization(user, "owner") },
          member: { removedAt: active ? null : undefined, user: search ? { displayName: contains(search) } : undefined } },
        orderBy: { memberId: "asc" }, take: limit + 1,
        select: { memberId: true, grantedAt: true, endedAt: true, member: { select: { role: true, user: { select: personFields } } } },
      });
      return rows.map(({ member, ...row }) => ({ ...row, member: { role: member.role,
        user: { displayName: member.user.displayName, enabled: member.user.disabledAt === null } } }));
    },
    async candidates(user: string, org: string, projectId: string, scope: "assignees" | "grant-candidates",
      { after, limit, search }: DirectoryPage) {
      const assigning = scope === "assignees";
      if (assigning) await authorizeProjectAccess(db, user, org, projectId, "write");
      else {
        await actor(db, user, org, "project_grants.manage");
        await project(db, org, projectId);
      }
      const grant = { organizationId: org, projectId, endedAt: null };
      const rows = await db.membership.findMany({
        where: {
          organizationId: org, id: { gt: after }, removedAt: null,
          user: { disabledAt: null, ...(search && { displayName: contains(search) }) },
          role: assigning ? { in: ["owner", "manager", "member"] } : undefined,
          projectMemberships: assigning ? { some: grant } : { none: grant },
          // Recheck caller scope in the directory query, including concurrent demotion.
          organization: { ...visibleOrganization(user, assigning ? undefined : "owner"),
            projects: { some: { id: projectId, archivedAt: null, memberships: assigning ? {
              some: { endedAt: null, member: { userId: user, role: { in: ["owner", "manager"] }, removedAt: null, user: { disabledAt: null } } },
            } : undefined } } },
        },
        orderBy: { id: "asc" }, take: limit + 1,
        select: { id: true, role: true, user: { select: { displayName: true } } },
      });
      return rows.map(({ id, role, user }) => ({ memberId: id, displayName: user.displayName, role }));
    },
    async revoke(user: string, org: string, projectId: string, memberId: string, req: string, expectedGrantedAt?: Date) {
      return db.$transaction(async tx => {
        const a = await lockedActor(tx, user, org, memberId, "project_grants.manage");
        await project(tx, org, projectId);
        const result = await endReviewedProjectGrant(tx, { organizationId: org, projectId, memberId }, new Date(), expectedGrantedAt);
        if (!result.count) throw expectedGrantedAt ? conflict() : missing();
        const unassigned = await unassignOpenTasks(tx, org, projectId, memberId, a.id);
        await audit(tx, org, a.id, user, req, "project.access_revoked", "project_membership", projectId,
          { membershipId: memberId, openTasksUnassigned: unassigned });
      });
    },
    async endGrantsForMembership(tx: Prisma.TransactionClient, org: string, memberId: string, actorMemberId: string, req: string) {
      const grants = await findMemberActiveGrants(tx, org, memberId);
      const ended = await endMemberActiveGrants(tx, org, memberId, new Date());
      for (const grant of grants) await unassignOpenTasks(tx, org, grant.projectId, memberId, actorMemberId);
      const roster = await deleteMemberRosterEntries(tx, org, memberId);
      if (ended.count || roster.count) {
        await insertAuditEvent(tx, { organizationId: org, actorKind: "member", actorMemberId, actorUserId: null,
          requestId: req, action: "membership.resource_access_ended", subjectType: "membership", subjectKey: memberId,
          detail: { endedProjectGrants: ended.count, removedTeamMemberships: roster.count } });
      }
    },
  };
}
