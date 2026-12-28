import type { Prisma, PrismaClient } from "../generated/prisma/client.js";

export interface CredentialRecord {
  id: string;
  normalizedEmail: string;
  displayName: string;
  platformAdmin: boolean;
  disabledAt: Date | null;
  passwordHash: string;
  credentialVersion: number;
}

export interface IdentityRepository {
  findByEmail(normalizedEmail: string): Promise<CredentialRecord | null>;
}

export function createIdentityRepository(prisma: PrismaClient): IdentityRepository {
  return {
    findByEmail: (normalizedEmail) => prisma.user.findUnique({
      where: { normalizedEmail },
      select: { id: true, normalizedEmail: true, displayName: true,
        platformAdmin: true, disabledAt: true, passwordHash: true, credentialVersion: true },
    }),
  };
}

export async function lockSessionAccount(tx: Prisma.TransactionClient, userId: string) {
  // Stabilize account state against writes while allowing independent sessions to proceed.
  const [account] = await tx.$queryRaw<{ disabledAt: Date | null; credentialVersion: number }[]>`
    SELECT disabled_at AS "disabledAt", credential_version AS "credentialVersion"
    FROM users WHERE id = ${userId}::uuid FOR SHARE`;
  return account;
}

export async function lockEnabledAccount(tx: Prisma.TransactionClient, userId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users
    WHERE id = ${userId}::uuid AND disabled_at IS NULL FOR SHARE`;
  return rows.length > 0;
}

export async function lockActiveAccountSession(tx: Prisma.TransactionClient, sessionId: string, userId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM auth_sessions WHERE id = ${sessionId}::uuid
    AND user_id = ${userId}::uuid AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR SHARE`;
  return rows.length > 0;
}

export function findTransferCredential(db: PrismaClient | Prisma.TransactionClient, id: string) {
  return db.user.findUnique({ where: { id }, select: { passwordHash: true, disabledAt: true, credentialVersion: true } });
}

// The caller holds the account lock used by login, refresh and other session writes.
export async function replaceAccountCredential(tx: Prisma.TransactionClient, id: string, credentialVersion: number,
  passwordHash: string, changedAt: Date, reason: "password_reset" | "password_changed") {
  const { count } = await tx.user.updateMany({ where: { id, disabledAt: null, credentialVersion },
    data: { passwordHash, credentialVersion: { increment: 1 }, credentialChangedAt: changedAt } });
  if (count !== 1) return false;
  await tx.$executeRaw`UPDATE auth_sessions SET revoked_at=GREATEST(${changedAt},created_at),revoke_reason=${reason}
    WHERE user_id=${id}::uuid AND revoked_at IS NULL`;
  await tx.$executeRaw`UPDATE refresh_tokens r SET used_at=GREATEST(${changedAt},r.issued_at) FROM auth_sessions s
    WHERE r.session_id=s.id AND s.user_id=${id}::uuid AND r.used_at IS NULL`;
  return true;
}

export function findEnabledAccountEmail(tx: Prisma.TransactionClient, id: string) {
  return tx.user.findFirst({ where: { id, disabledAt: null }, select: { normalizedEmail: true } });
}

export function insertInvitedAccount(tx: Prisma.TransactionClient, user: Pick<Prisma.UserCreateManyInput,
  "normalizedEmail" | "displayName" | "passwordHash" | "identityOrigin" | "emailRecoveryPolicy" | "emailVerifiedAt" | "emailVerificationMethod">) {
  return tx.user.createManyAndReturn({ data: [user], select: { id: true }, skipDuplicates: true });
}
