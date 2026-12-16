import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
type Db = PrismaClient | Prisma.TransactionClient;
export const organizationFields = { id: true, name: true, slug: true, createdAt: true } as const;
export const callerFields = { id: true, role: true, joinedAt: true } as const;
export function findActiveOrganization(db: Db, organizationId: string) { return db.organization.findFirst({ where: { id: organizationId, archivedAt: null }, select: { id: true } }); }
export function organizationDirectory(db: Db, cursor: string | undefined, userId: string, limit: number) {
    return db.organization.findMany({ where: { archivedAt: null, id: cursor ? { gt: cursor } : undefined,
            memberships: { some: { userId, removedAt: null, user: { disabledAt: null } } } },
        orderBy: { id: "asc" }, take: limit + 1,
        select: { id: true, name: true, slug: true, createdAt: true,
            memberships: { where: { userId, removedAt: null }, take: 1, select: { id: true, role: true } } } });
}
export function organizationWithMembership(db: Db, id: string, active: Prisma.MembershipWhereInput) {
    return db.organization.findFirst({
        where: { id, archivedAt: null, memberships: { some: active } },
        select: { ...organizationFields, memberships: { where: active, select: callerFields } },
    });
}
