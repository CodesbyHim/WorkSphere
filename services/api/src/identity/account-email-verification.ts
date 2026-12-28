import type { PrismaClient } from "../generated/prisma/client.js";
import type { IdentityEmailRuntime } from "../email/identity-intake.js";
import { DomainError } from "../organizations/service.js";
import { createIdentityChallenges } from "./challenges.js";
import { createIdentityChallengePolicy } from "./challenge-policy.js";
import { identityDatabaseTime, lockIdentityAccount } from "./challenge.repository.js";
import { canonicalIdentityRecipient } from "./challenge-secrets.js";
import { lockActiveAccountSession, findTransferCredential } from "./identity.repository.js";
import { verifyPassword } from "./password.js";
import { AuthenticationError } from "./credentials.js";

type Session = { userId: string; sessionId: string };
const purpose = "verify_existing_email" as const;
export const invalidEmailProof = () => new DomainError(400, "INVALID_OR_EXPIRED_LINK", "Verification link is invalid or expired.");

export function createAccountEmailVerification(db: PrismaClient, email: IdentityEmailRuntime) {
  const challenges = createIdentityChallenges(createIdentityChallengePolicy(), email.secrets);
  return {
    async request(session: Session, password: string) {
      const observed = await findTransferCredential(db, session.userId);
      if (!observed || observed.disabledAt || !await verifyPassword(observed.passwordHash, password)) throw new AuthenticationError();
      await db.$transaction(async tx => {
        const account = await lockIdentityAccount(tx, session.userId);
        if (!account || account.disabledAt || account.credentialVersion !== observed.credentialVersion ||
            !await lockActiveAccountSession(tx, session.sessionId, session.userId)) throw new AuthenticationError();
        if (account.emailVerifiedAt || account.identityOrigin === "synthetic" ||
            canonicalIdentityRecipient(account.normalizedEmail) !== account.normalizedEmail) return;
        await email.enqueueIntake(tx, { purpose, email: account.normalizedEmail, userId: account.id,
          credentialVersion: account.credentialVersion });
      });
    },
    async complete(session: Session, token: string, requestId: string) {
      await db.$transaction(async tx => {
        const account = await lockIdentityAccount(tx, session.userId);
        if (!account || account.disabledAt || !await lockActiveAccountSession(tx, session.sessionId, session.userId)) {
          throw new AuthenticationError();
        }
        if (account.emailVerifiedAt || account.identityOrigin === "synthetic" ||
            !await challenges.consumeProof(tx, { purpose, userId: session.userId, token })) throw invalidEmailProof();
        const now = await identityDatabaseTime(tx);
        await tx.user.update({ where: { id: session.userId }, data: {
          emailVerifiedAt: now, emailVerificationMethod: "authenticated_challenge",
        } });
        await tx.identityChallenge.updateMany({ where: { purpose, userId: session.userId, consumedAt: null, invalidatedAt: null },
          data: { invalidatedAt: now, tokenDigest: null } });
        await tx.$executeRaw`UPDATE identity_email_requests SET status=CASE WHEN expires_at <= ${now} THEN 'expired' ELSE 'suppressed' END,
          resolved_at=${now},fingerprint_key_version=NULL,recipient_fingerprint=NULL,recipient_ciphertext=NULL,
          recipient_nonce=NULL,encryption_key_version=NULL,user_id=NULL,credential_version=NULL
          WHERE purpose=${purpose} AND user_id=${session.userId}::uuid AND status='pending'`;
        await tx.auditEvent.create({ data: { actorKind: "user", actorUserId: session.userId, action: "user.email_verified",
          subjectType: "user", subjectKey: session.userId, requestId, detail: { method: "authenticated_challenge" } } });
      });
    },
  };
}
