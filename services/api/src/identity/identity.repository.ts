import type { Prisma, PrismaClient } from "../generated/prisma/client.js";

export interface CredentialRecord {
  id: string;
  normalizedEmail: string;
  displayName: string;
  platformAdmin: boolean;
  disabledAt: Date | null;
  passwordHash: string;
}

export interface IdentityRepository {
  findByEmail(normalizedEmail: string): Promise<CredentialRecord | null>;
}

export function createIdentityRepository(prisma: PrismaClient): IdentityRepository {
  return {
    findByEmail: (normalizedEmail) => prisma.user.findUnique({
      where: { normalizedEmail },
      select: { id: true, normalizedEmail: true, displayName: true,
        platformAdmin: true, disabledAt: true, passwordHash: true },
    }),
  };
}

export async function lockEnabledAccount(tx: Prisma.TransactionClient, userId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users
    WHERE id = ${userId}::uuid AND disabled_at IS NULL FOR SHARE`;
  return rows.length > 0;
}

export async function lockActiveTransferSession(tx: Prisma.TransactionClient, sessionId: string, userId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM auth_sessions WHERE id = ${sessionId}::uuid
    AND user_id = ${userId}::uuid AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR SHARE`;
  return rows.length > 0;
}

export function findTransferCredential(db: PrismaClient, id: string) {
  return db.user.findUnique({ where: { id }, select: { passwordHash: true, disabledAt: true } });
}

export function findCurrentPasswordHash(tx: Prisma.TransactionClient, id: string) {
  return tx.user.findUnique({ where: { id }, select: { passwordHash: true } });
}

export function findEnabledAccountEmail(tx: Prisma.TransactionClient, id: string) {
  return tx.user.findFirst({ where: { id, disabledAt: null }, select: { normalizedEmail: true } });
}

export function insertInvitedAccount(tx: Prisma.TransactionClient, user: {
  normalizedEmail: string; displayName: string; passwordHash: string;
}) {
  return tx.user.createManyAndReturn({ data: [user], select: { id: true }, skipDuplicates: true });
}
