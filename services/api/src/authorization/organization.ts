import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { hasOrganizationPermission, type OrganizationPermission, type OrganizationRole } from "./policy.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class AuthorizationError extends Error {
  constructor(readonly status: 403 | 404) { super(status === 404 ? "Resource not found." : "Access denied."); }
}

export interface OrganizationContext {
  readonly organizationId: string;
  readonly membershipId: string;
  readonly userId: string;
  readonly role: OrganizationRole;
}

export async function lockMemberAccounts(tx: Prisma.TransactionClient, organizationId: string, actorId: string, targetId = actorId,
  includeOwners = false) {
  // Keep account availability stable until commit. Call after locking the organization.
  await tx.$queryRaw`SELECT u.id FROM users u JOIN memberships m ON m.user_id = u.id
    WHERE m.organization_id = ${organizationId}::uuid AND m.removed_at IS NULL
      AND (m.id IN (${actorId}::uuid, ${targetId}::uuid) OR (${includeOwners} AND m.role = 'owner'))
    ORDER BY u.id FOR SHARE OF u`;
}

export function createOrganizationAuthorization(prisma: PrismaClient) {
  async function authorize(userId: string, organizationId: string, permission: OrganizationPermission): Promise<OrganizationContext> {
    if (!uuid.test(userId) || !uuid.test(organizationId)) throw new AuthorizationError(404);
    const membership = await prisma.membership.findFirst({
      where: { userId, organizationId, removedAt: null, organization: { archivedAt: null }, user: { disabledAt: null } },
      select: { id: true, role: true },
    });
    // A missing, removed, disabled or foreign membership looks like an absent tenant.
    if (!membership) throw new AuthorizationError(404);
    if (!hasOrganizationPermission(membership.role, permission)) throw new AuthorizationError(403);
    return { organizationId, membershipId: membership.id, userId, role: membership.role as OrganizationRole };
  }

  async function invitation(userId: string, organizationId: string, invitationId: string) {
    // Authorization precedes the resource lookup, and the lookup carries the
    // verified tenant predicate. Foreign and missing IDs get the same result.
    await authorize(userId, organizationId, "invitations.manage");
    if (!uuid.test(invitationId)) throw new AuthorizationError(404);
    const found = await prisma.invitation.findFirst({ where: { id: invitationId, organizationId } });
    if (!found) throw new AuthorizationError(404);
    return found;
  }

  return { authorize, invitation };
}
