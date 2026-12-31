import { randomUUID, timingSafeEqual } from "node:crypto";
import type { IdentityChallenge, IdentityEmailRequest, Prisma, PrismaClient } from "../generated/prisma/client.js";
import type { IdentityChallengePolicy, IdentityPurpose } from "./challenge-policy.js";
import {
  closeIdentityChallenge, expireIdentityRequest, finishIdentityRequest, identityDatabaseTime, lockIdentityAccount, lockIdentityChallenge,
  lockIdentityRecipient, lockIdentityRequest, readIdentityAccount, readIdentityQuota,
} from "./challenge.repository.js";
import { canonicalIdentityRecipient, identityTokenDigest, type IdentityChallengeSecrets } from "./challenge-secrets.js";
import { opaqueToken } from "./tokens.js";

type Db = PrismaClient | Prisma.TransactionClient;
type Account = NonNullable<Awaited<ReturnType<typeof readIdentityAccount>>>;
type IntakeInput = { email: string; requestId?: string } & (
  { purpose: "registration" | "password_reset" }
  | { purpose: "verify_existing_email"; userId: string; credentialVersion: number }
);
type ProofInput = { token: string } & (
  { purpose: "registration" | "password_reset" } | { purpose: "verify_existing_email"; userId: string }
);
type ChallengeScope = { purpose: "registration" } | { purpose: "password_reset" | "verify_existing_email"; userId: string };
type RecipientData = Pick<IdentityEmailRequest, "fingerprintKeyVersion" | "recipientFingerprint" |
  "recipientCiphertext" | "recipientNonce" | "encryptionKeyVersion">;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const after = (date: Date, seconds: number) => new Date(date.getTime() + seconds * 1000);
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && timingSafeEqual(a, b);
const recipientKey = (row: RecipientData) => row.fingerprintKeyVersion && row.recipientFingerprint
  ? { fingerprintKeyVersion: row.fingerprintKeyVersion, recipientFingerprint: row.recipientFingerprint } : null;

export function identityAccountEligible<T extends Pick<Account, "disabledAt" | "emailVerifiedAt" |
  "emailRecoveryPolicy" | "platformAdmin" | "identityOrigin">>(account: T | null, purpose: IdentityPurpose): account is T {
  return account !== null && account.disabledAt === null && (purpose !== "password_reset" ||
    (account.emailVerifiedAt !== null && account.emailRecoveryPolicy === "verified_email" && !account.platformAdmin
      && account.identityOrigin !== "operator" && account.identityOrigin !== "synthetic"));
}

export function createIdentityChallenges(policy: IdentityChallengePolicy, secrets: IdentityChallengeSecrets,
  permitsIntake: (purpose: IdentityPurpose, email: string) => boolean = () => true) {
  const ttl = { registration: policy.registrationTtlSeconds, password_reset: policy.resetTtlSeconds,
    verify_existing_email: policy.verificationTtlSeconds };

  function matchesRecipient(row: RecipientData, email: string) {
    const key = recipientKey(row);
    return key !== null && sameBytes(key.recipientFingerprint, secrets.recipientFingerprint(email, key.fingerprintKeyVersion).recipientFingerprint);
  }

  function decryptedRecipient(row: RecipientData & { id: string }, purpose: IdentityPurpose, kind: "intake" | "challenge") {
    if (!row.recipientCiphertext || !row.recipientNonce || !row.encryptionKeyVersion) throw new Error("Identity recipient data unavailable.");
    const email = secrets.decryptRecipient({ id: row.id, purpose, kind }, {
      recipientCiphertext: row.recipientCiphertext, recipientNonce: row.recipientNonce, encryptionKeyVersion: row.encryptionKeyVersion,
    });
    if (canonicalIdentityRecipient(email) !== email || !matchesRecipient(row, email)) throw new Error("Identity recipient data unavailable.");
    return email;
  }

  function locateProof(db: Db, input: ProofInput, digest: Uint8Array<ArrayBuffer>) {
    return db.identityChallenge.findUnique({ where: { tokenDigest: digest, purpose: input.purpose,
      ...(input.purpose === "verify_existing_email" ? { userId: input.userId } : {}) } });
  }

  async function usableSubject(db: Db, challenge: IdentityChallenge, purpose: IdentityPurpose, account: Account | null) {
    if (challenge.consumedAt || challenge.invalidatedAt || challenge.expiresAt <= await identityDatabaseTime(db)) return null;
    if (purpose === "registration") {
      const email = decryptedRecipient(challenge, purpose, "challenge");
      if (!permitsIntake(purpose, email)) return null;
      const existing = await db.user.findUnique({ where: { normalizedEmail: email }, select: { id: true } });
      return existing ? null : { email };
    }
    if (!identityAccountEligible(account, purpose) || account.credentialVersion !== challenge.credentialVersion
      || !matchesRecipient(challenge, account.normalizedEmail)) return null;
    return { userId: account.id, credentialVersion: account.credentialVersion };
  }

  return {
    async createIntake(tx: Prisma.TransactionClient, input: IntakeInput) {
      const email = canonicalIdentityRecipient(input.email);
      const requestId = input.requestId ?? randomUUID();
      if (!email || !uuid.test(requestId)) throw new Error("Invalid identity request.");
      let binding = {};
      if (input.purpose === "verify_existing_email") {
        if (!permitsIntake(input.purpose, email)) return null;
        const account = await lockIdentityAccount(tx, input.userId);
        if (!identityAccountEligible(account, input.purpose) || account.credentialVersion !== input.credentialVersion
          || account.normalizedEmail !== email) return null;
        binding = { userId: account.id, credentialVersion: account.credentialVersion };
      }
      // Anonymous intake uses the same durable path for every admitted request.
      const id = randomUUID();
      const key = secrets.recipientFingerprint(email);
      await lockIdentityRecipient(tx, key);
      const createdAt = await identityDatabaseTime(tx);
      return tx.identityEmailRequest.create({ data: {
        id, purpose: input.purpose, requestId, createdAt, expiresAt: after(createdAt, policy.intakeTtlSeconds), ...binding,
        ...key, ...secrets.encryptRecipient({ id, purpose: input.purpose, kind: "intake" }, email),
      }, select: { id: true, expiresAt: true } });
    },

    // The caller owns this transaction and any subsequent delivery record writes.
    async issueChallenge(tx: Prisma.TransactionClient, intakeId: string) {
      const candidate = await tx.identityEmailRequest.findUnique({ where: { id: intakeId } });
      if (candidate?.status !== "pending") return null;
      const purpose = candidate.purpose as IdentityPurpose;
      const key = recipientKey(candidate);
      if (!key) return null;
      // Expired intake can be retired even after its encryption key is unavailable.
      if (candidate.expiresAt <= await identityDatabaseTime(tx)) {
        await expireIdentityRequest(tx, intakeId);
        return null;
      }
      const email = decryptedRecipient(candidate, purpose, "intake");
      const resetTarget = purpose === "password_reset"
        ? await tx.user.findUnique({ where: { normalizedEmail: email }, select: { id: true } }) : null;
      const userId = candidate.userId ?? resetTarget?.id;
      const account = userId ? await lockIdentityAccount(tx, userId) : null;
      await lockIdentityRecipient(tx, key);
      const intake = await lockIdentityRequest(tx, intakeId);
      if (intake?.status !== "pending") return null;
      const now = await identityDatabaseTime(tx);
      if (intake.expiresAt <= now) {
        await finishIdentityRequest(tx, intakeId, "expired", now);
        return null;
      }
      const existingRegistration = purpose === "registration" &&
        await tx.user.findUnique({ where: { normalizedEmail: email }, select: { id: true } });
      if (!permitsIntake(purpose, email) || existingRegistration || (purpose !== "registration" &&
        (!identityAccountEligible(account, purpose) || account.normalizedEmail !== email ||
          (purpose === "verify_existing_email" && account.credentialVersion !== intake.credentialVersion) ||
          (purpose === "password_reset" && account.credentialChangedAt && account.credentialChangedAt >= intake.createdAt)))) {
        await finishIdentityRequest(tx, intakeId, "suppressed", now);
        return null;
      }
      const quota = await readIdentityQuota(tx, key, purpose, now);
      if (quota.hourly >= policy.reservationsPerRecipientHour || quota.daily >= policy.reservationsPerRecipientDay
        || quota.live >= policy.livePerPurpose || (quota.lastForPurpose && after(quota.lastForPurpose, policy.resendCooldownSeconds) > now)) {
        await finishIdentityRequest(tx, intakeId, "suppressed", now);
        return null;
      }
      const id = randomUUID(), token = opaqueToken();
      const expiresAt = after(now, ttl[purpose]);
      const encrypted = purpose === "registration" ? secrets.encryptRecipient({ kind: "challenge", id, purpose }, email) : {};
      await tx.identityChallenge.create({ data: {
        id, intakeId, purpose, ...key, ...encrypted, userId: account?.id, credentialVersion: account?.credentialVersion,
        tokenDigest: identityTokenDigest(purpose, token)!, issuedAt: now, expiresAt,
      }, select: { id: true } });
      await finishIdentityRequest(tx, intakeId, "processed", now);
      return { id, purpose, token, recipient: email, issuedAt: now, expiresAt };
    },

    // A point-in-time check for admission before password work. Only consumeProof authorizes a commit.
    async checkProof(db: Db, input: ProofInput) {
      const digest = identityTokenDigest(input.purpose, input.token);
      if (!digest) return null;
      const candidate = await locateProof(db, input, digest);
      if (!candidate) return null;
      const account = candidate.userId ? await readIdentityAccount(db, candidate.userId) : null;
      return usableSubject(db, candidate, input.purpose, account);
    },

    async consumeProof(tx: Prisma.TransactionClient, input: ProofInput) {
      const digest = identityTokenDigest(input.purpose, input.token);
      if (!digest) return null;
      const candidate = await locateProof(tx, input, digest);
      const key = candidate && recipientKey(candidate);
      if (!candidate || !key) return null;
      const account = candidate.userId ? await lockIdentityAccount(tx, candidate.userId) : null;
      await lockIdentityRecipient(tx, key);
      const challenge = await lockIdentityChallenge(tx, candidate.id);
      if (!challenge?.tokenDigest || !sameBytes(challenge.tokenDigest, digest)) return null;
      const subject = await usableSubject(tx, challenge, input.purpose, account);
      if (!subject || !await closeIdentityChallenge(tx, challenge.id, input.purpose, { state: "consumed", digest })) return null;
      return { id: challenge.id, ...subject };
    },

    async invalidateChallenge(tx: Prisma.TransactionClient, id: string, scope: ChallengeScope) {
      const candidate = await tx.identityChallenge.findUnique({ where: { id, purpose: scope.purpose,
        userId: scope.purpose === "registration" ? null : scope.userId } });
      const key = candidate && recipientKey(candidate);
      if (!candidate || !key || candidate.consumedAt || candidate.invalidatedAt) return false;
      if (candidate.userId) await lockIdentityAccount(tx, candidate.userId);
      await lockIdentityRecipient(tx, key);
      if (!await lockIdentityChallenge(tx, id)) return false;
      return closeIdentityChallenge(tx, id, scope.purpose, { state: "invalidated" });
    },
  };
}
