import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import type { IntegrationEnvironment } from "../config/integrations.js";
import { createIdentityChallengePolicy, type IdentityChallengePolicy, type IdentityPurpose } from "../identity/challenge-policy.js";
import { createIdentityChallenges } from "../identity/challenges.js";
import { finishIdentityRequest, identityDatabaseTime, lockIdentityAccount, lockIdentityRequest } from "../identity/challenge.repository.js";
import { createIdentityChallengeSecrets, type IdentityChallengeSecrets, type IdentityKeyConfig } from "../identity/challenge-secrets.js";
import { eventContractError, type IdentityOutboxJob } from "../outbox/contract.js";
import type { IdentityNotice } from "./template.js";

export type IdentityEmailRuntime = ReturnType<typeof createIdentityEmailRuntime>;
type ReservationAdmission = () => Promise<boolean>;

export function readIdentityEmailSettings(env: NodeJS.ProcessEnv) {
  const flag = env.IDENTITY_EMAIL_ENABLED ?? "false";
  if (flag !== "true" && flag !== "false") throw new Error("IDENTITY_EMAIL_CONFIGURATION_INVALID");
  if (!env.IDENTITY_EMAIL_KEYS && flag === "false") return;
  try {
    const secrets = createIdentityChallengeSecrets(JSON.parse(env.IDENTITY_EMAIL_KEYS ?? "") as IdentityKeyConfig);
    return { enabled: flag === "true", secrets };
  } catch { throw new Error("IDENTITY_EMAIL_CONFIGURATION_INVALID"); }
}

const noticeActions = { password_reset_notice: "user.password_reset", password_change_notice: "user.password_changed" } as const;
const proofDeadlineMs = 15 * 60_000;
const noticeDeadlineMs = 24 * 60 * 60_000;

export function createIdentityEmailRuntime(
  prisma: PrismaClient, config: IntegrationEnvironment,
  { enabled, secrets, policy = createIdentityChallengePolicy() }: {
    enabled: boolean; secrets: IdentityChallengeSecrets; policy?: IdentityChallengePolicy;
  },
  admitReservation: ReservationAdmission,
) {
  if (config.EMAIL_PROVIDER === "disabled" || !config.EMAIL_FROM || !config.FRONTEND_ORIGIN ||
      config.FRONTEND_ORIGIN !== config.AUTH_TRUSTED_ORIGIN) throw new Error("IDENTITY_EMAIL_CONFIGURATION_INVALID");
  const sender = config.EMAIL_FROM, origin = config.FRONTEND_ORIGIN;
  const challenges = createIdentityChallenges(policy, secrets);

  async function insertDelivery(tx: Prisma.TransactionClient, id: string, kind: IdentityPurpose | IdentityNotice,
    createdAt: Date, sendDeadline: Date, source: Pick<Prisma.EmailDeliveryUncheckedCreateInput,
      "challengeId" | "mutationAuditId" | "noticeUserId" | "noticeFingerprint" | "noticeFingerprintVersion">) {
    await tx.emailDelivery.create({ data: {
      id, kind, createdAt, sendDeadline, scope: "identity", provider: config.EMAIL_PROVIDER,
      identitySender: sender, identityOrigin: origin, idempotencyKey: `identity-mail-${id}`, ...source,
    }, select: { id: true } });
  }

  async function insertSendEvent(tx: Prisma.TransactionClient, id: string) {
    await tx.outboxEvent.create({ data: { scope: "identity", kind: "identity.email_delivery",
      payloadVersion: 2, identityDeliveryId: id, payload: { deliveryId: id } }, select: { id: true } });
  }

  return {
    enabled, secrets,
    async enqueueIntake(tx: Prisma.TransactionClient, input: Parameters<typeof challenges.createIntake>[1]) {
      if (!enabled) return null;
      const request = await challenges.createIntake(tx, input);
      if (!request) return null;
      await tx.outboxEvent.create({ data: { scope: "identity", kind: "identity.email_intake", payloadVersion: 2,
        identityIntakeId: request.id, payload: { intakeId: request.id } }, select: { id: true } });
      return request;
    },
    // The credential mutation holds the account lock throughout proof and delivery retirement.
    async retireCredentialProofs(tx: Prisma.TransactionClient, userId: string, now: Date) {
      await tx.identityChallenge.updateMany({
        where: { userId, consumedAt: null, invalidatedAt: null },
        data: { invalidatedAt: now, tokenDigest: null },
      });
      await tx.$executeRaw`UPDATE identity_email_requests SET status=CASE WHEN expires_at<=${now} THEN 'expired' ELSE 'suppressed' END,
        resolved_at=${now},fingerprint_key_version=NULL,recipient_fingerprint=NULL,recipient_ciphertext=NULL,
        recipient_nonce=NULL,encryption_key_version=NULL,user_id=NULL,credential_version=NULL
        WHERE user_id=${userId}::uuid AND status='pending'`;
      // Anonymous reset intake is fenced by credentialChangedAt at issuance. Leave reserved sends
      // under their existing lease so the provider outcome can still reconcile.
      const cancelled = await tx.emailDelivery.updateManyAndReturn({
        where: { scope: "identity", state: "pending", challenge: { userId } },
        data: { state: "cancelled", errorCode: "credential_changed", terminalAt: now },
        select: { id: true },
      });
      const ids = cancelled.map(row => row.id);
      if (ids.length) {
        await tx.identityDeliverySecret.deleteMany({ where: { deliveryId: { in: ids } } });
        await tx.outboxEvent.updateMany({
          where: { scope: "identity", identityDeliveryId: { in: ids }, state: { notIn: ["completed", "failed"] } },
          data: { state: "completed", completedAt: now, leaseToken: null, leaseUntil: null, errorCode: null },
        });
      }
    },
    // Called inside the credential and audit transaction.
    async enqueueNotice(tx: Prisma.TransactionClient, input: { auditId: string; userId: string; kind: IdentityNotice }) {
      if (!enabled) return null;
      const user = await lockIdentityAccount(tx, input.userId);
      if (!user || user.disabledAt || !user.emailVerifiedAt) return null;
      const audit = await tx.auditEvent.findFirst({ where: { id: input.auditId, organizationId: null, subjectType: "user",
        subjectKey: user.id, action: noticeActions[input.kind] }, select: { occurredAt: true } });
      if (!audit) return null;
      const existing = await tx.emailDelivery.findUnique({ where: { mutationAuditId: input.auditId }, select: { id: true } });
      if (existing) return existing.id;
      const now = await identityDatabaseTime(tx);
      const deadline = new Date(audit.occurredAt.getTime() + noticeDeadlineMs);
      if (deadline <= now) return null;
      const fingerprint = secrets.recipientFingerprint(user.normalizedEmail);
      const id = randomUUID();
      await insertDelivery(tx, id, input.kind, now, deadline, { mutationAuditId: input.auditId, noticeUserId: user.id,
        noticeFingerprint: fingerprint.recipientFingerprint, noticeFingerprintVersion: fingerprint.fingerprintKeyVersion });
      await insertSendEvent(tx, id);
      return id;
    },
    async processIntake(job: IdentityOutboxJob) {
      const event = await prisma.outboxEvent.findUnique({ where: { id: job.eventId, scope: "identity" },
        include: { identityIntake: { select: { status: true, expiresAt: true } } } });
      if (!event || event.state === "completed" || event.state === "failed") return;
      if (job.kind !== "identity.email_intake" || event.kind !== job.kind || !event.identityIntakeId || eventContractError(event)) {
        throw new Error("IDENTITY_INTAKE_EVENT_INVALID");
      }
      const id = event.identityIntakeId;
      // Redis admission never runs while an identity row is locked.
      if (enabled && event.identityIntake?.status === "pending" &&
        event.identityIntake.expiresAt > await identityDatabaseTime(prisma) && !await admitReservation()) {
        await prisma.$executeRaw`UPDATE outbox_events SET state='pending', next_attempt_at=clock_timestamp()+interval '1 minute',
          lease_token=NULL, lease_until=NULL WHERE id=${job.eventId}::uuid AND scope='identity' AND state NOT IN ('completed','failed')`;
        return;
      }
      await prisma.$transaction(async tx => {
        let issued = false;
        if (enabled) {
          const proof = await challenges.issueChallenge(tx, id);
          if (proof) {
            const deliveryId = randomUUID();
            const deadline = new Date(Math.min(proof.issuedAt.getTime() + proofDeadlineMs, proof.expiresAt.getTime()));
            await insertDelivery(tx, deliveryId, proof.purpose, proof.issuedAt, deadline, { challengeId: proof.id });
            const secret = secrets.encryptDeliveryToken({ deliveryId, challengeId: proof.id, purpose: proof.purpose }, proof.token);
            await tx.identityDeliverySecret.create({ data: { deliveryId, challengeId: proof.id, purpose: proof.purpose, ...secret },
              select: { deliveryId: true } });
            await insertSendEvent(tx, deliveryId);
            issued = true;
          }
        } else {
          const request = await lockIdentityRequest(tx, id);
          if (request?.status === "pending") {
            const now = await identityDatabaseTime(tx);
            await finishIdentityRequest(tx, id, request.expiresAt <= now ? "expired" : "suppressed", now);
          }
        }
        const count = await tx.$executeRaw`UPDATE outbox_events SET state='completed', completed_at=clock_timestamp(),
          lease_token=NULL, lease_until=NULL, error_code=NULL WHERE id=${job.eventId}::uuid AND scope='identity'
          AND state NOT IN ('completed','failed')`;
        if (issued && count !== 1) throw new Error("IDENTITY_INTAKE_EVENT_TERMINAL");
      });
    },
  };
}
