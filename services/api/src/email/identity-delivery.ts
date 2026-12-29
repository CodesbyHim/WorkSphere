import { timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import type { IdentityPurpose } from "../identity/challenge-policy.js";
import { identityAccountEligible } from "../identity/challenges.js";
import { identityTokenDigest, type IdentityChallengeSecrets } from "../identity/challenge-secrets.js";
import { identityEmailTemplate, type IdentityEmailKind } from "./template.js";
import type { EmailMessage } from "./provider.js";

type Account = { normalizedEmail: string; credentialVersion: number; disabledAt: Date | null;
  emailVerifiedAt: Date | null; platformAdmin: boolean; identityOrigin: string; emailRecoveryPolicy: string };
type Challenge = { id: string; purpose: IdentityPurpose; userId: string | null; credentialVersion: number | null;
  expiresAt: Date; consumedAt: Date | null; invalidatedAt: Date | null; tokenDigest: Buffer | null;
  fingerprintKeyVersion: string | null; recipientFingerprint: Buffer | null;
  recipientCiphertext: Buffer | null; recipientNonce: Buffer | null; encryptionKeyVersion: string | null };
export type IdentityDelivery = {
  id: string; organizationId: null; kind: IdentityEmailKind; state: string; attempts: number;
  nextAttemptAt: Date; leaseUntil: Date | null; sendDeadline: Date; provider: string; idempotencyKey: string;
  templateVersion: number; sender: string; origin: string; challengeId: string | null;
  noticeUserId: string | null; noticeFingerprint: Buffer | null; noticeFingerprintVersion: string | null;
};

const challengeColumns = `id, purpose, user_id AS "userId", credential_version AS "credentialVersion", expires_at AS "expiresAt",
  consumed_at AS "consumedAt", invalidated_at AS "invalidatedAt", token_digest AS "tokenDigest",
  fingerprint_key_version AS "fingerprintKeyVersion", recipient_fingerprint AS "recipientFingerprint",
  recipient_ciphertext AS "recipientCiphertext", recipient_nonce AS "recipientNonce", encryption_key_version AS "encryptionKeyVersion"`;
const equal = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

export async function lockIdentityDelivery(db: PoolClient, id: string) {
  const source = (await db.query<{ challenge_id: string | null; notice_user_id: string | null }>(
    "SELECT challenge_id, notice_user_id FROM email_deliveries WHERE id=$1 AND scope='identity'", [id])).rows[0];
  if (!source) return;
  const preliminary = source.challenge_id ? (await db.query<Challenge>(
    `SELECT ${challengeColumns} FROM identity_challenges WHERE id=$1`, [source.challenge_id])).rows[0] : undefined;
  const userId = preliminary?.userId ?? source.notice_user_id;
  const account = userId ? (await db.query<Account>(`
    SELECT normalized_email AS "normalizedEmail", credential_version AS "credentialVersion", disabled_at AS "disabledAt",
      email_verified_at AS "emailVerifiedAt", platform_admin AS "platformAdmin", identity_origin AS "identityOrigin",
      email_recovery_policy AS "emailRecoveryPolicy" FROM users WHERE id=$1 FOR SHARE`, [userId])).rows[0] : undefined;
  if (preliminary?.recipientFingerprint) {
    await db.query(`SELECT 1 FROM identity_challenge_recipients WHERE fingerprint_key_version=$1 AND recipient_fingerprint=$2 FOR SHARE`,
      [preliminary.fingerprintKeyVersion, preliminary.recipientFingerprint]);
  }
  const challenge = preliminary ? (await db.query<Challenge>(
    `SELECT ${challengeColumns} FROM identity_challenges WHERE id=$1 FOR SHARE`, [preliminary.id])).rows[0] : undefined;
  const row = (await db.query<IdentityDelivery>(`
    SELECT id, organization_id AS "organizationId", kind, state, attempts, next_attempt_at AS "nextAttemptAt",
      lease_until AS "leaseUntil", send_deadline AS "sendDeadline", provider, idempotency_key AS "idempotencyKey",
      template_version AS "templateVersion", identity_sender AS sender, identity_origin AS origin, challenge_id AS "challengeId",
      notice_user_id AS "noticeUserId", notice_fingerprint AS "noticeFingerprint", notice_fingerprint_version AS "noticeFingerprintVersion"
    FROM email_deliveries WHERE id=$1 AND scope='identity' FOR UPDATE`, [id])).rows[0];
  return row ? { row, challenge, account } : undefined;
}

export async function buildIdentityMessage(db: PoolClient, locked: NonNullable<Awaited<ReturnType<typeof lockIdentityDelivery>>>,
  secrets: IdentityChallengeSecrets, earliestCompletion: number): Promise<EmailMessage | null> {
  const { row, challenge, account } = locked;
  let recipient: string, token: string | undefined;
  if (challenge) {
    if (challenge.purpose !== row.kind || challenge.consumedAt || challenge.invalidatedAt || !challenge.tokenDigest
      || challenge.expiresAt.getTime() < earliestCompletion + 5 * 60_000
      || !challenge.recipientFingerprint || !challenge.fingerprintKeyVersion) return null;
    if (challenge.purpose === "registration") {
      if (!challenge.recipientCiphertext || !challenge.recipientNonce || !challenge.encryptionKeyVersion) return null;
      recipient = secrets.decryptRecipient({ id: challenge.id, kind: "challenge", purpose: challenge.purpose }, {
        recipientCiphertext: Buffer.from(challenge.recipientCiphertext), recipientNonce: Buffer.from(challenge.recipientNonce),
        encryptionKeyVersion: challenge.encryptionKeyVersion,
      });
      if ((await db.query("SELECT 1 FROM users WHERE normalized_email=$1", [recipient])).rowCount) return null;
    } else {
      if (!identityAccountEligible(account ?? null, challenge.purpose) || !account ||
          account.credentialVersion !== challenge.credentialVersion) return null;
      recipient = account.normalizedEmail;
    }
    if (!equal(challenge.recipientFingerprint, secrets.recipientFingerprint(recipient, challenge.fingerprintKeyVersion).recipientFingerprint)) return null;
    const secret = (await db.query<{ ciphertext: Buffer; nonce: Buffer; keyVersion: string }>(
      `SELECT ciphertext,nonce,key_version AS "keyVersion" FROM identity_delivery_secrets
      WHERE delivery_id=$1 AND challenge_id=$2 AND purpose=$3`, [row.id, challenge.id, challenge.purpose])).rows[0];
    if (!secret) throw new Error("IDENTITY_DELIVERY_SECRET_UNAVAILABLE");
    token = secrets.decryptDeliveryToken({ deliveryId: row.id, challengeId: challenge.id, purpose: challenge.purpose }, secret);
    const digest = identityTokenDigest(challenge.purpose, token);
    if (!digest || !equal(digest, challenge.tokenDigest)) throw new Error("IDENTITY_DELIVERY_SECRET_UNAVAILABLE");
  } else {
    if (row.challengeId || !account || account.disabledAt || !account.emailVerifiedAt ||
      !row.noticeFingerprint || !row.noticeFingerprintVersion) return null;
    recipient = account.normalizedEmail;
    if (!equal(row.noticeFingerprint, secrets.recipientFingerprint(recipient, row.noticeFingerprintVersion).recipientFingerprint)) return null;
  }
  return { ...identityEmailTemplate({ kind: row.kind, origin: row.origin, version: row.templateVersion, token }),
    from: row.sender, to: recipient, idempotencyKey: row.idempotencyKey };
}
