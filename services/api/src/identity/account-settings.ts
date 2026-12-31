import type { PrismaClient } from "../generated/prisma/client.js";
import type { IdentityEmailRuntime } from "../email/identity-intake.js";
import { DomainError } from "../organizations/service.js";
import { identityDatabaseTime, lockIdentityAccount } from "./challenge.repository.js";
import { identityAccountEligible } from "./challenges.js";
import { canonicalIdentityRecipient } from "./challenge-secrets.js";
import { AuthenticationError } from "./credentials.js";
import { findTransferCredential, lockActiveAccountSession, replaceAccountCredential } from "./identity.repository.js";
import { hashPassword, verifyPassword } from "./password.js";
import { retireCredentialProofs } from "../email/identity-credential-work.js";

type Session = { userId: string; sessionId: string };
const profileFields = { id: true, normalizedEmail: true, displayName: true, emailVerifiedAt: true,
  disabledAt: true, platformAdmin: true, identityOrigin: true, emailRecoveryPolicy: true } as const;

export function createAccountSettings(db: PrismaClient, capabilities: { recovery: boolean; verification: boolean },
  email?: IdentityEmailRuntime) {
  function profile(account: Awaited<ReturnType<typeof readProfile>>) {
    if (!account || account.disabledAt) throw new AuthenticationError();
    const { id, normalizedEmail, displayName, emailVerifiedAt } = account;
    const canonicalMailbox = canonicalIdentityRecipient(normalizedEmail) === normalizedEmail &&
      (email?.permitsDelivery(normalizedEmail) ?? true);
    return { id, normalizedEmail, displayName, emailVerifiedAt,
      selfServiceRecoveryAvailable: capabilities.recovery && canonicalMailbox && identityAccountEligible(account, "password_reset"),
      canRequestEmailVerification: capabilities.verification && canonicalMailbox && !emailVerifiedAt && account.identityOrigin !== "synthetic" };
  }
  const readProfile = ({ userId, sessionId }: Session) => db.user.findFirst({
    where: { id: userId, disabledAt: null, sessions: { some: { id: sessionId, revokedAt: null, expiresAt: { gt: new Date() } } } },
    select: profileFields,
  });
  return {
    async read(session: Session) { return profile(await readProfile(session)); },
    update(session: Session, displayName: string, requestId: string) {
      return db.$transaction(async tx => {
        const locked = await lockIdentityAccount(tx, session.userId);
        if (!locked || locked.disabledAt || !await lockActiveAccountSession(tx, session.sessionId, session.userId)) {
          throw new AuthenticationError();
        }
        const account = await tx.user.findUniqueOrThrow({ where: { id: session.userId }, select: profileFields });
        if (account.displayName === displayName) return profile(account);
        await tx.user.update({ where: { id: session.userId }, data: { displayName }, select: { id: true } });
        await tx.auditEvent.create({ data: { actorKind: "user", actorUserId: session.userId, action: "user.profile_updated",
          subjectType: "user", subjectKey: session.userId, requestId }, select: { id: true } });
        return profile({ ...account, displayName });
      });
    },
    async changePassword(session: Session, input: { currentPassword: string; newPassword: string }, requestId: string) {
      const observed = await findTransferCredential(db, session.userId);
      if (!observed || observed.disabledAt || !await verifyPassword(observed.passwordHash, input.currentPassword)) {
        throw new AuthenticationError();
      }
      // Argon2 receives UTF-8 bytes. Guard against different strings encoding the same password.
      if (Buffer.from(input.currentPassword).equals(Buffer.from(input.newPassword))) {
        throw new DomainError(400, "PASSWORD_UNCHANGED", "Choose a different password.");
      }
      const passwordHash = await hashPassword(input.newPassword);
      await db.$transaction(async tx => {
        const account = await lockIdentityAccount(tx, session.userId);
        if (!account || account.disabledAt || account.credentialVersion !== observed.credentialVersion ||
          !await lockActiveAccountSession(tx, session.sessionId, session.userId)) throw new AuthenticationError();
        const now = await identityDatabaseTime(tx);
        if (!await replaceAccountCredential(tx, session.userId, observed.credentialVersion, passwordHash, now, "password_changed")) {
          throw new AuthenticationError();
        }
        await retireCredentialProofs(tx, session.userId, now);
        const audit = await tx.auditEvent.create({ data: { actorKind: "user", actorUserId: session.userId,
          action: "user.password_changed", subjectType: "user", subjectKey: session.userId, requestId }, select: { id: true } });
        if (email?.enabled && email.permitsDelivery(account.normalizedEmail) &&
          account.emailVerifiedAt && account.identityOrigin !== "synthetic" &&
          canonicalIdentityRecipient(account.normalizedEmail) === account.normalizedEmail &&
          !await email.enqueueNotice(tx, { userId: session.userId, auditId: audit.id, kind: "password_change_notice" })) {
          throw new Error("Password change notice could not be queued.");
        }
      });
    },
  };
}
