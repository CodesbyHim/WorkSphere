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
