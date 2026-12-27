import type { Prisma } from "../generated/prisma/client.js";

type InvitationEmailInsert = Pick<Prisma.EmailDeliveryUncheckedCreateInput,
  "id" | "organizationId" | "invitationId" | "provider" | "idempotencyKey" | "createdAt">;

export function insertInvitationDelivery(tx: Prisma.TransactionClient, data: InvitationEmailInsert) {
  return tx.emailDelivery.create({ data });
}

export function insertInvitationDeliverySecret(tx: Prisma.TransactionClient, data: Prisma.InvitationDeliverySecretUncheckedCreateInput) {
  return tx.invitationDeliverySecret.create({ data });
}

export function deleteInvitationDeliverySecret(tx: Prisma.TransactionClient, organizationId: string, invitationId: string) {
  return tx.invitationDeliverySecret.deleteMany({ where: { organizationId, invitationId } });
}

export function deleteRevokedInvitationSecrets(tx: Prisma.TransactionClient, organizationId: string, invitationIds: string[]) {
  return tx.invitationDeliverySecret.deleteMany({ where: { organizationId, invitationId: { in: invitationIds } } });
}
