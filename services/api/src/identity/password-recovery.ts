import type { PrismaClient } from "../generated/prisma/client.js";
import type { IdentityEmailRuntime } from "../email/identity-intake.js";
import { retireCredentialProofs } from "../email/identity-credential-work.js";
import { invalidEmailProof } from "./account-email-verification.js";
import { createIdentityChallengePolicy } from "./challenge-policy.js";
import { identityDatabaseTime } from "./challenge.repository.js";
import { createIdentityChallenges } from "./challenges.js";
import { replaceAccountCredential } from "./identity.repository.js";
import { hashPassword } from "./password.js";

const purpose = "password_reset" as const;

export function createPasswordRecovery(db: PrismaClient, email: IdentityEmailRuntime) {
  const challenges = createIdentityChallenges(createIdentityChallengePolicy(), email.secrets);
  return {
    async request(address: string, requestId: string) {
      await db.$transaction(tx => email.enqueueIntake(tx, { purpose, email: address, requestId }));
    },
    async check(token: string) {
      const subject = await challenges.checkProof(db, { purpose, token });
      if (!subject?.userId) throw invalidEmailProof();
      return { userId: subject.userId };
    },
    async complete(input: { token: string; newPassword: string }, requestId: string) {
      const passwordHash = await hashPassword(input.newPassword);
      await db.$transaction(async tx => {
        // The proof service locks the account before the recipient and challenge, then rechecks eligibility and expiry.
        const proof = await challenges.consumeProof(tx, { purpose, token: input.token });
        if (!proof?.userId || proof.credentialVersion === undefined) throw invalidEmailProof();
        const now = await identityDatabaseTime(tx);
        if (!await replaceAccountCredential(tx, proof.userId, proof.credentialVersion, passwordHash, now, purpose)) {
          throw invalidEmailProof();
        }
        await retireCredentialProofs(tx, proof.userId, now);
        const audit = await tx.auditEvent.create({ data: {
          actorKind: "system", action: "user.password_reset", subjectType: "user", subjectKey: proof.userId, requestId,
        }, select: { id: true } });
        if (!await email.enqueueNotice(tx, { userId: proof.userId, auditId: audit.id, kind: "password_reset_notice" })) {
          throw new Error("Password reset notice could not be queued.");
        }
      });
    },
  };
}
