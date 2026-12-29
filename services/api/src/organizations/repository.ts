import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
type Db = PrismaClient | Prisma.TransactionClient;
export const organizationFields = { id: true, name: true, slug: true, createdAt: true } as const;
export const callerFields = { id: true, role: true, joinedAt: true } as const;
export async function lockActiveOrganization(tx: Prisma.TransactionClient, organizationId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM organizations WHERE id = ${organizationId}::uuid AND archived_at IS NULL FOR UPDATE`;
    return rows.length > 0;
}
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

type MembershipRole = Prisma.MembershipUncheckedCreateInput["role"];

export function findOrganizationActor(db: Db, organizationId: string, userId: string) {
    return db.membership.findFirst({ where: { organizationId, userId, removedAt: null, user: { disabledAt: null } } });
}

export function insertOrganization(tx: Prisma.TransactionClient, name: string, slug: string) {
    return tx.organization.create({ data: { name, slug } });
}

export function insertOrganizationMember(tx: Prisma.TransactionClient, organizationId: string, userId: string, role: MembershipRole) {
    return tx.membership.create({ data: { organizationId, userId, role } });
}

export function findOrganizationMembership(tx: Prisma.TransactionClient, organizationId: string, userId: string) {
    return tx.membership.findUnique({ where: { organizationId_userId: { organizationId, userId } } });
}

export function findMemberForReview(tx: Prisma.TransactionClient, organizationId: string, id: string) {
    return tx.membership.findFirst({
        where: { id, organizationId, removedAt: null }, include: { user: { select: { disabledAt: true } } },
    });
}

export function findOtherEnabledOwner(tx: Prisma.TransactionClient, organizationId: string, excludedMemberId: string) {
    return tx.membership.findFirst({
        where: { organizationId, id: { not: excludedMemberId }, role: "owner", removedAt: null, user: { disabledAt: null } },
        select: { id: true },
    });
}

export function restoreOrganizationMember(tx: Prisma.TransactionClient, id: string, role: MembershipRole, joinedAt: Date) {
    return tx.membership.update({ where: { id }, data: { role, removedAt: null, joinedAt } });
}

export function updateMemberRole(tx: Prisma.TransactionClient, id: string, role: MembershipRole) {
    return tx.membership.update({ where: { id }, data: { role }, select: callerFields });
}

export function updateFormerOwnerRole(tx: Prisma.TransactionClient, id: string, role: MembershipRole) {
    return tx.membership.update({ where: { id }, data: { role } });
}

export function markMemberRemoved(tx: Prisma.TransactionClient, id: string, removedAt: Date) {
    return tx.membership.update({ where: { id }, data: { removedAt } });
}

export function findActiveMemberByEmail(tx: Prisma.TransactionClient, organizationId: string, normalizedEmail: string) {
    return tx.membership.findFirst({ where: { organizationId, removedAt: null, user: { normalizedEmail } }, select: { id: true } });
}

export const invitationFields = {
    id: true, organizationId: true, normalizedEmail: true, offeredRole: true, state: true,
    createdAt: true, expiresAt: true, resolvedAt: true, verificationMode: true,
    inviter: { select: { id: true, role: true, removedAt: true, user: { select: { displayName: true, disabledAt: true } } } },
} satisfies Prisma.InvitationSelect;

export type Invitation = Prisma.InvitationGetPayload<{ select: typeof invitationFields }>;

export async function invitationDatabaseTime(db: Db) {
    const [row] = await db.$queryRaw<{ now: Date }[]>`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
    return row.now;
}

export function lockInvitationAccounts(tx: Prisma.TransactionClient, sponsorId: string, recipientId?: string) {
    return tx.$queryRaw`SELECT u.id FROM users u
      WHERE u.id = ${recipientId ?? null}::uuid OR u.id = (SELECT user_id FROM memberships WHERE id = ${sponsorId}::uuid)
      ORDER BY u.id FOR SHARE`;
}

export function lockInvitationRow(tx: Prisma.TransactionClient, organizationId: string, id: string) {
    return tx.$queryRaw`SELECT id FROM invitations
      WHERE id = ${id}::uuid AND organization_id = ${organizationId}::uuid FOR UPDATE`;
}

// The service acquires the scoped invitation lock before rereading by ID.
export function readLockedInvitation(tx: Prisma.TransactionClient, id: string) {
    return tx.invitation.findUnique({ where: { id }, select: invitationFields });
}

export function findScopedInvitation(tx: Prisma.TransactionClient, organizationId: string, id: string) {
    return tx.invitation.findFirst({ where: { id, organizationId }, select: invitationFields });
}

export function findInvitationByDigest(db: Db, tokenDigest: Prisma.InvitationUncheckedCreateInput["tokenDigest"]) {
    return db.invitation.findUnique({ where: { tokenDigest }, select: invitationFields });
}

export function findPendingInvitation(tx: Prisma.TransactionClient, organizationId: string, normalizedEmail: string) {
    return tx.invitation.findFirst({ where: { organizationId, normalizedEmail, state: "pending" }, select: invitationFields });
}

type InvitationInsert = Pick<Prisma.InvitationUncheckedCreateInput,
    "organizationId" | "normalizedEmail" | "offeredRole" | "inviterId" | "tokenDigest" | "verificationMode" | "createdAt" | "expiresAt">;

export function insertInvitation(tx: Prisma.TransactionClient, data: InvitationInsert) {
    return tx.invitation.create({ data, select: invitationFields });
}

export function retireInvitation(tx: Prisma.TransactionClient, id: string, state: Invitation["state"], resolvedAt: Date) {
    return tx.invitation.update({ where: { id }, data: { state, resolvedAt } });
}

export function revokeInvitation(tx: Prisma.TransactionClient, id: string, resolvedAt: Date) {
    return tx.invitation.update({ where: { id }, data: { state: "revoked", resolvedAt }, select: { id: true, state: true } });
}

export function revokeSponsorInvitations(tx: Prisma.TransactionClient, organizationId: string, inviterId: string, resolvedAt: Date) {
    return tx.invitation.updateManyAndReturn({
        where: { organizationId, inviterId, state: "pending" }, data: { state: "revoked", resolvedAt }, select: { id: true },
    });
}

export function consumePendingInvitation(tx: Prisma.TransactionClient, organizationId: string, invitationId: string, memberId: string) {
    return tx.$executeRaw`
      WITH instant AS (SELECT date_trunc('milliseconds', clock_timestamp()) AS observed_at)
      UPDATE invitations
      SET state = 'accepted', accepted_member_id = ${memberId}::uuid, resolved_at = instant.observed_at
      FROM instant
      WHERE invitations.id = ${invitationId}::uuid AND organization_id = ${organizationId}::uuid
        AND state = 'pending' AND expires_at > instant.observed_at`;
}

export async function organizationOnboarding(db: Db, organizationId: string, ownerId: string) {
    const activeTeammate = { removedAt: null, id: { not: ownerId }, user: { disabledAt: null } };
    const liveProject = { organizationId, archivedAt: null };
    const teammateGrant = { endedAt: null, member: activeTeammate };
    const now = await invitationDatabaseTime(db);
    const [invitation, teammate, project, visibleProject, grant, task] = await Promise.all([
        db.invitation.findFirst({ where: { organizationId, state: "pending", expiresAt: { gt: now },
            inviter: { role: "owner", removedAt: null, user: { disabledAt: null } } }, select: { id: true } }),
        db.membership.findFirst({ where: { organizationId, ...activeTeammate }, select: { id: true } }),
        db.project.findFirst({ where: liveProject, select: { id: true } }),
        db.project.findFirst({ where: { ...liveProject, memberships: { some: { memberId: ownerId, endedAt: null } } },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true } }),
        db.projectMembership.findFirst({ where: { organizationId, project: liveProject, ...teammateGrant }, select: { projectId: true } }),
        db.task.findFirst({ where: { organizationId, archivedAt: null, project: liveProject,
            assignee: { ...teammateGrant, member: { ...activeTeammate, role: { in: ["owner", "manager", "member"] } } } },
            select: { id: true } }),
    ]);
    return { invited: Boolean(invitation || teammate), teammateJoined: Boolean(teammate), projectCreated: Boolean(project),
        teammateGranted: Boolean(grant), taskAssigned: Boolean(task), projectId: visibleProject?.id ?? null };
}
