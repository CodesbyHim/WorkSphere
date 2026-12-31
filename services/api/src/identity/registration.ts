import type { PrismaClient } from "../generated/prisma/client.js";
import type { IdentityEmailRuntime } from "../email/identity-intake.js";
import { invalidEmailProof } from "./account-email-verification.js";
import { createIdentityChallengePolicy } from "./challenge-policy.js";
import { createIdentityChallenges } from "./challenges.js";
import { identityDatabaseTime } from "./challenge.repository.js";
import { hashPassword } from "./password.js";

const purpose = "registration" as const;

export function createRegistration(db: PrismaClient, email: IdentityEmailRuntime) {
  const challenges = createIdentityChallenges(createIdentityChallengePolicy(), email.secrets, email.permitsIntake);
  return {
    async request(address: string, requestId: string) {
      await db.$transaction(tx => email.enqueueIntake(tx, { purpose, email: address, requestId }));
    },
    async check(token: string) {
      const subject = await challenges.checkProof(db, { purpose, token });
      if (!subject?.email) throw invalidEmailProof();
      return subject.email;
    },
    async complete(input: { token: string; displayName: string; password: string }, requestId: string) {
      const passwordHash = await hashPassword(input.password);
      await db.$transaction(async tx => {
        const proof = await challenges.consumeProof(tx, { purpose, token: input.token });
        if (!proof?.email) throw invalidEmailProof();
        const verifiedAt = await identityDatabaseTime(tx);
        const [user] = await tx.user.createManyAndReturn({ data: [{
          normalizedEmail: proof.email, passwordHash, displayName: input.displayName,
          identityOrigin: "public_registration", emailVerifiedAt: verifiedAt, emailVerificationMethod: purpose,
          emailRecoveryPolicy: "verified_email",
        }], skipDuplicates: true, select: { id: true } });
        if (!user) throw invalidEmailProof();
        const { expiresAt, fingerprintKeyVersion, recipientFingerprint } = await tx.identityChallenge.findUniqueOrThrow({
          where: { id: proof.id }, select: { expiresAt: true, fingerprintKeyVersion: true, recipientFingerprint: true },
        });
        // The unique insert may have waited for an invitation transaction.
        const now = await identityDatabaseTime(tx);
        if (expiresAt <= now) throw invalidEmailProof();
        if (!fingerprintKeyVersion || !recipientFingerprint) throw new Error("Registration proof scope unavailable.");
        await tx.identityChallenge.updateMany({
          where: { purpose, fingerprintKeyVersion, recipientFingerprint, consumedAt: null, invalidatedAt: null },
          data: { invalidatedAt: now, tokenDigest: null, recipientCiphertext: null, recipientNonce: null, encryptionKeyVersion: null },
        });
        await tx.$executeRaw`UPDATE identity_email_requests SET status=CASE WHEN expires_at <= ${now} THEN 'expired' ELSE 'suppressed' END,
          resolved_at=${now},fingerprint_key_version=NULL,recipient_fingerprint=NULL,recipient_ciphertext=NULL,
          recipient_nonce=NULL,encryption_key_version=NULL WHERE purpose=${purpose}
          AND fingerprint_key_version=${fingerprintKeyVersion} AND recipient_fingerprint=${recipientFingerprint} AND status='pending'`;
        await tx.auditEvent.create({ data: { actorKind: "user", actorUserId: user.id, action: "user.created",
          subjectType: "user", subjectKey: user.id, requestId, detail: { method: purpose } } });
      });
    },
  };
}
