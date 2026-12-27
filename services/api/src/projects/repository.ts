import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
type Db = PrismaClient | Prisma.TransactionClient;
export const teamFields = {
    id: true, organizationId: true, name: true, createdAt: true,
    _count: { select: { memberships: { where: { member: { removedAt: null } } } } },
} satisfies Prisma.TeamSelect;
export const personFields = { displayName: true, disabledAt: true } as const;
export function findScopedTeam(db: Db, organizationId: string, id: string, organization: Prisma.OrganizationWhereInput | undefined) { return db.team.findFirst({ where: { organizationId, id, archivedAt: null, organization }, select: teamFields }); }
export function findScopedTeamId(db: Db, organizationId: string, id: string) { return db.team.findFirst({ where: { organizationId, id, archivedAt: null }, select: { id: true } }); }
export function findScopedProject(db: Db, org: string, id: string) { return db.project.findFirst({ where: { organizationId: org, id, archivedAt: null }, select: { id: true, organizationId: true } }); }

type TeamMemberScope = { organizationId: string; teamId: string; memberId: string };
type GrantScope = { organizationId: string; projectId: string; memberId: string };

export function findProjectActor(db: Db, organizationId: string, userId: string) {
    return db.membership.findFirst({
        where: { organizationId, userId, removedAt: null, organization: { archivedAt: null }, user: { disabledAt: null } },
        select: { id: true, role: true },
    });
}

export function findActiveTargetMember(tx: Prisma.TransactionClient, organizationId: string, id: string) {
    return tx.membership.findFirst({
        where: { organizationId, id, removedAt: null, user: { disabledAt: null } }, select: { id: true },
    });
}

export function insertTeamMember(tx: Prisma.TransactionClient, data: TeamMemberScope) {
    return tx.teamMembership.create({ data, select: { teamId: true, memberId: true, joinedAt: true } });
}

export function deleteReviewedTeamMember(tx: Prisma.TransactionClient, scope: TeamMemberScope, joinedAt?: Date) {
    return tx.teamMembership.deleteMany({ where: { ...scope, joinedAt } });
}

export function findTeamMember(tx: Prisma.TransactionClient, where: TeamMemberScope) {
    return tx.teamMembership.findFirst({ where, select: { joinedAt: true } });
}

export function deleteMemberRosterEntries(tx: Prisma.TransactionClient, organizationId: string, memberId: string) {
    return tx.teamMembership.deleteMany({ where: { organizationId, memberId } });
}

export function insertProject(tx: Prisma.TransactionClient, data: { organizationId: string; projectKey: string; title: string }) {
    return tx.project.create({ data, select: { id: true, organizationId: true, projectKey: true, title: true, createdAt: true } });
}

export function findProjectGrant(tx: Prisma.TransactionClient, scope: GrantScope) {
    return tx.projectMembership.findUnique({ where: { organizationId_projectId_memberId: scope } });
}

export function insertProjectGrant(tx: Prisma.TransactionClient, data: GrantScope) {
    return tx.projectMembership.create({ data });
}

export function restoreProjectGrant(tx: Prisma.TransactionClient, scope: GrantScope, grantedAt: Date) {
    return tx.projectMembership.update({ where: { organizationId_projectId_memberId: scope }, data: { endedAt: null, grantedAt } });
}

export function endReviewedProjectGrant(tx: Prisma.TransactionClient, scope: GrantScope, endedAt: Date, grantedAt?: Date) {
    return tx.projectMembership.updateMany({ where: { ...scope, endedAt: null, grantedAt }, data: { endedAt } });
}

export function findMemberActiveGrants(tx: Prisma.TransactionClient, organizationId: string, memberId: string) {
    return tx.projectMembership.findMany({ where: { organizationId, memberId, endedAt: null }, select: { projectId: true } });
}

export function endMemberActiveGrants(tx: Prisma.TransactionClient, organizationId: string, memberId: string, endedAt: Date) {
    return tx.projectMembership.updateMany({ where: { organizationId, memberId, endedAt: null }, data: { endedAt } });
}
