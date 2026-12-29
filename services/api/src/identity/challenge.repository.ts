import { Prisma, type PrismaClient } from "../generated/prisma/client.js";
import type { IdentityPurpose } from "./challenge-policy.js";

type Db = PrismaClient | Prisma.TransactionClient;
export type RecipientScopeKey = { fingerprintKeyVersion: string; recipientFingerprint: Uint8Array };
const accountFields = { id: true, normalizedEmail: true, disabledAt: true, credentialVersion: true,
  credentialChangedAt: true, emailVerifiedAt: true, emailRecoveryPolicy: true, identityOrigin: true, platformAdmin: true } as const;

export function readIdentityAccount(db: Db, id: string) {
  return db.user.findUnique({ where: { id }, select: accountFields });
}

export async function lockIdentityAccount(tx: Prisma.TransactionClient, id: string) {
  const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE id=${id}::uuid FOR NO KEY UPDATE`;
  return row ? readIdentityAccount(tx, id) : null;
}

export async function lockIdentityRecipient(tx: Prisma.TransactionClient, key: RecipientScopeKey) {
  await tx.$executeRaw`INSERT INTO identity_challenge_recipients (fingerprint_key_version, recipient_fingerprint)
    VALUES (${key.fingerprintKeyVersion}, ${key.recipientFingerprint}) ON CONFLICT DO NOTHING`;
  const [row] = await tx.$queryRaw<{ fingerprint_key_version: string }[]>`SELECT fingerprint_key_version FROM identity_challenge_recipients
    WHERE fingerprint_key_version=${key.fingerprintKeyVersion} AND recipient_fingerprint=${key.recipientFingerprint} FOR UPDATE`;
  if (!row) throw new Error("Identity recipient lock unavailable.");
}

export async function identityDatabaseTime(db: Db) {
  const [row] = await db.$queryRaw<{ now: Date }[]>`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
  return row.now;
}

export async function lockIdentityRequest(tx: Prisma.TransactionClient, id: string) {
  const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM identity_email_requests WHERE id=${id}::uuid FOR UPDATE`;
  return row ? tx.identityEmailRequest.findUnique({ where: { id } }) : null;
}

export async function finishIdentityRequest(tx: Prisma.TransactionClient, id: string,
  status: "processed" | "suppressed" | "expired", now: Date) {
  await tx.identityEmailRequest.update({ where: { id }, data: { status, resolvedAt: now,
    fingerprintKeyVersion: null, recipientFingerprint: null, recipientCiphertext: null,
    recipientNonce: null, encryptionKeyVersion: null, userId: null, credentialVersion: null } });
}

export async function expireIdentityRequest(tx: Prisma.TransactionClient, id: string) {
  const request = await lockIdentityRequest(tx, id);
  if (request?.status !== "pending") return false;
  const now = await identityDatabaseTime(tx);
  if (request.expiresAt > now) return false;
  await finishIdentityRequest(tx, id, "expired", now);
  return true;
}

export async function readIdentityQuota(tx: Prisma.TransactionClient, key: RecipientScopeKey, purpose: IdentityPurpose, now: Date) {
  const [quota] = await tx.$queryRaw<{ hourly: number; daily: number; live: number; lastForPurpose: Date | null }[]>`
    SELECT count(*) FILTER (WHERE issued_at > ${now}::timestamptz - interval '1 hour')::integer AS hourly,
      count(*)::integer AS daily, max(issued_at) FILTER (WHERE purpose=${purpose}) AS "lastForPurpose",
      count(*) FILTER (WHERE purpose=${purpose} AND consumed_at IS NULL AND invalidated_at IS NULL
        AND expires_at > ${now}::timestamptz)::integer AS live
    FROM identity_challenges
    WHERE fingerprint_key_version=${key.fingerprintKeyVersion} AND recipient_fingerprint=${key.recipientFingerprint}
      AND issued_at > ${now}::timestamptz - interval '24 hours'`;
  return quota;
}

export async function lockIdentityChallenge(tx: Prisma.TransactionClient, id: string) {
  const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM identity_challenges WHERE id=${id}::uuid FOR UPDATE`;
  return row ? tx.identityChallenge.findUnique({ where: { id } }) : null;
}

export async function closeIdentityChallenge(tx: Prisma.TransactionClient, id: string, purpose: IdentityPurpose,
  transition: { state: "consumed"; digest: Uint8Array } | { state: "invalidated" }) {
  const terminalTime = transition.state === "consumed"
    ? Prisma.sql`consumed_at=instant.observed_at` : Prisma.sql`invalidated_at=instant.observed_at`;
  const live = transition.state === "consumed"
    ? Prisma.sql`AND token_digest=${transition.digest} AND expires_at > instant.observed_at` : Prisma.empty;
  return (await tx.$executeRaw`
    WITH instant AS MATERIALIZED (SELECT date_trunc('milliseconds', clock_timestamp()) AS observed_at)
    UPDATE identity_challenges SET ${terminalTime}, token_digest=NULL, recipient_ciphertext=NULL,
      recipient_nonce=NULL, encryption_key_version=NULL
    FROM instant WHERE id=${id}::uuid AND purpose=${purpose} AND consumed_at IS NULL AND invalidated_at IS NULL ${live}`) === 1;
}
